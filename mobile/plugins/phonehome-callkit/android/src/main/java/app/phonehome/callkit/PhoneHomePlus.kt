package app.phonehome.callkit

import android.app.Activity
import android.content.Context
import android.content.SharedPreferences
import com.android.billingclient.api.AcknowledgePurchaseParams
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import java.text.NumberFormat
import java.util.Currency

/**
 * PhoneHome's one-time unlocks on Android (docs/pricing.md); mirrors PhoneHomePlus.swift.
 * Everything the web app does stays free. Without the unlock, the 30-day trial, or an
 * install from before the unlock existed, a call push shows a plain "is calling"
 * notification instead of the full-screen incoming call.
 *
 * Google Play one-time products, round prices: plus_personal $5, plus_family $10,
 * plus_upgrade $5 (personal → family). Play has no free one-time product, so the trial is
 * tracked on the device.
 */
object PhoneHomePlus {
    const val PERSONAL = "plus_personal"
    const val FAMILY = "plus_family"
    const val UPGRADE = "plus_upgrade"
    private val ALL = listOf(PERSONAL, FAMILY, UPGRADE)
    private const val PREFS = "phonehome_plus"
    private const val KEY_TIER = "tier"
    private const val KEY_TRIAL_START = "trial_started_at"
    private const val TRIAL_MS = 30L * 24 * 60 * 60 * 1000
    /** 2026-12-23T00:00Z. Installs from before the unlock existed keep ringing. */
    private const val UNLOCK_CUTOFF_MS = 1797984000000L

    @Volatile private var client: BillingClient? = null
    @Volatile private var pending: ((Result<JSObject>) -> Unit)? = null

    private fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun installedBeforeUnlock(context: Context): Boolean = try {
        context.packageManager.getPackageInfo(context.packageName, 0).firstInstallTime < UNLOCK_CUTOFF_MS
    } catch (_: Exception) {
        false
    }

    /** Read from the cache, so a push that wakes a closed app can decide at once. */
    fun ringsWhenClosed(context: Context): Boolean {
        val p = prefs(context)
        val trialStart = p.getLong(KEY_TRIAL_START, 0L)
        val trialActive = trialStart > 0 && System.currentTimeMillis() < trialStart + TRIAL_MS
        return p.getString(KEY_TIER, "none") != "none" || trialActive || installedBeforeUnlock(context)
    }

    fun status(context: Context): JSObject {
        val p = prefs(context)
        val tier = p.getString(KEY_TIER, "none") ?: "none"
        val trialStart = p.getLong(KEY_TRIAL_START, 0L)
        val trialEnds = if (trialStart > 0) trialStart + TRIAL_MS else 0L
        val trialActive = trialStart > 0 && System.currentTimeMillis() < trialEnds
        val grandfathered = installedBeforeUnlock(context)
        return JSObject().apply {
            put("tier", tier)
            put("trialActive", trialActive)
            put("trialUsed", trialStart > 0)
            if (trialEnds > 0) put("trialEndsAt", trialEnds)
            put("grandfathered", grandfathered)
            put("ringsWhenClosed", tier != "none" || trialActive || grandfathered)
        }
    }

    private fun client(context: Context): BillingClient {
        client?.let { return it }
        val app = context.applicationContext
        val built = BillingClient.newBuilder(app)
            .setListener { result, purchases -> onPurchasesUpdated(app, result, purchases) }
            .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
            .enableAutoServiceReconnection()
            .build()
        client = built
        return built
    }

    private fun connected(context: Context, block: (BillingClient?) -> Unit) {
        val c = client(context)
        if (c.isReady) {
            block(c)
            return
        }
        c.startConnection(object : BillingClientStateListener {
            override fun onBillingSetupFinished(result: BillingResult) {
                block(if (result.responseCode == BillingClient.BillingResponseCode.OK) c else null)
            }

            override fun onBillingServiceDisconnected() {}
        })
    }

    /** Ask Play what this account owns, then report the status. */
    fun refresh(context: Context, done: ((JSObject) -> Unit)? = null) {
        val app = context.applicationContext
        connected(app) { c ->
            if (c == null) {
                done?.invoke(status(app))
                return@connected
            }
            val params = QueryPurchasesParams.newBuilder()
                .setProductType(BillingClient.ProductType.INAPP)
                .build()
            c.queryPurchasesAsync(params) { result, purchases ->
                if (result.responseCode == BillingClient.BillingResponseCode.OK) record(app, c, purchases)
                done?.invoke(status(app))
            }
        }
    }

    private fun record(context: Context, c: BillingClient, purchases: List<Purchase>) {
        var tier = "none"
        for (purchase in purchases) {
            if (purchase.purchaseState != Purchase.PurchaseState.PURCHASED) continue
            // Play refunds purchases that are not acknowledged within three days.
            if (!purchase.isAcknowledged) {
                val ack = AcknowledgePurchaseParams.newBuilder().setPurchaseToken(purchase.purchaseToken).build()
                c.acknowledgePurchase(ack) { }
            }
            if (purchase.products.any { it == FAMILY || it == UPGRADE }) {
                tier = "family"
            } else if (purchase.products.contains(PERSONAL) && tier == "none") {
                tier = "personal"
            }
        }
        val before = ringsWhenClosed(context)
        prefs(context).edit().putString(KEY_TIER, tier).apply()
        val after = status(context)
        if (before != ringsWhenClosed(context)) PhoneHomeEvents.emit("plusStatus", after)
    }

    /** Localized prices for the purchase screen. */
    fun products(context: Context, done: (JSArray) -> Unit) {
        val app = context.applicationContext
        connected(app) { c ->
            val list = JSArray()
            if (c == null) {
                done(list)
                return@connected
            }
            val params = QueryProductDetailsParams.newBuilder()
                .setProductList(ALL.map {
                    QueryProductDetailsParams.Product.newBuilder()
                        .setProductId(it)
                        .setProductType(BillingClient.ProductType.INAPP)
                        .build()
                })
                .build()
            c.queryProductDetailsAsync(params) { _, result ->
                for (details in result.productDetailsList) {
                    list.put(JSObject().apply {
                        put("kind", kindOf(details.productId))
                        put("price", details.oneTimePurchaseOfferDetails?.let { roundPrice(it) }.orEmpty())
                        put("name", details.name)
                    })
                }
                done(list)
            }
        }
    }

    /**
     * "$5", not "$5.00": a whole amount drops the cents, in Play's currency and the
     * phone's number format. A price with cents keeps Play's formattedPrice.
     */
    private fun roundPrice(offer: ProductDetails.OneTimePurchaseOfferDetails): String {
        val micros = offer.priceAmountMicros
        if (micros % 1_000_000L != 0L) return offer.formattedPrice
        return try {
            NumberFormat.getCurrencyInstance().apply {
                currency = Currency.getInstance(offer.priceCurrencyCode)
                minimumFractionDigits = 0
                maximumFractionDigits = 0
            }.format(micros / 1_000_000L)
        } catch (e: IllegalArgumentException) {
            offer.formattedPrice
        }
    }

    private fun kindOf(productId: String): String = when (productId) {
        PERSONAL -> "personal"
        FAMILY -> "family"
        UPGRADE -> "upgrade"
        else -> "unknown"
    }

    /** kind: personal | family | upgrade | trial */
    fun purchase(activity: Activity, kind: String, done: (Result<JSObject>) -> Unit) {
        val app = activity.applicationContext
        if (kind == "trial") {
            val p = prefs(app)
            if (p.getLong(KEY_TRIAL_START, 0L) == 0L) {
                p.edit().putLong(KEY_TRIAL_START, System.currentTimeMillis()).apply()
            }
            val s = status(app)
            PhoneHomeEvents.emit("plusStatus", s)
            done(Result.success(s))
            return
        }
        val id = when (kind) {
            "personal" -> PERSONAL
            "family" -> FAMILY
            "upgrade" -> UPGRADE
            else -> {
                done(Result.failure(IllegalArgumentException("Unknown PhoneHome purchase.")))
                return
            }
        }
        if (kind == "upgrade" && prefs(app).getString(KEY_TIER, "none") != "personal") {
            done(Result.failure(IllegalStateException("The family upgrade is for people who already own PhoneHome for themselves.")))
            return
        }
        connected(app) { c ->
            if (c == null) {
                done(Result.failure(IllegalStateException("Google Play billing is not available.")))
                return@connected
            }
            val params = QueryProductDetailsParams.newBuilder()
                .setProductList(listOf(
                    QueryProductDetailsParams.Product.newBuilder()
                        .setProductId(id)
                        .setProductType(BillingClient.ProductType.INAPP)
                        .build()
                ))
                .build()
            c.queryProductDetailsAsync(params) { _, result ->
                val details = result.productDetailsList.firstOrNull()
                if (details == null) {
                    done(Result.failure(IllegalStateException("Google Play did not return this purchase. Try again later.")))
                    return@queryProductDetailsAsync
                }
                val flow = BillingFlowParams.newBuilder()
                    .setProductDetailsParamsList(listOf(
                        BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(details).build()
                    ))
                    .build()
                activity.runOnUiThread {
                    pending = done
                    val launched = c.launchBillingFlow(activity, flow)
                    if (launched.responseCode != BillingClient.BillingResponseCode.OK) {
                        pending = null
                        done(Result.failure(IllegalStateException(launched.debugMessage.ifBlank { "The purchase could not start." })))
                    }
                }
            }
        }
    }

    private fun onPurchasesUpdated(context: Context, result: BillingResult, purchases: List<Purchase>?) {
        val callback = pending
        pending = null
        when (result.responseCode) {
            BillingClient.BillingResponseCode.OK,
            BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED ->
                refresh(context) { callback?.invoke(Result.success(it)) }
            BillingClient.BillingResponseCode.USER_CANCELED ->
                callback?.invoke(Result.success(status(context)))
            else ->
                callback?.invoke(Result.failure(IllegalStateException(result.debugMessage.ifBlank { "The purchase did not complete." })))
        }
    }
}
