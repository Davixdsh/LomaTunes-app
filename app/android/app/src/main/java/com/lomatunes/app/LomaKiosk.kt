package com.lomatunes.app

import android.app.Activity
import android.app.ActivityManager
import android.app.KeyguardManager
import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.UserManager
import android.util.Log

class LomaKioskAdmin : DeviceAdminReceiver()

internal object LomaKiosk {
    val enabled: Boolean get() = BuildConfig.LOMA_KIOSK && !BuildConfig.DEBUG

    private var configured = false
    @Volatile private var policyError: String? = null

    fun activated(context: Context): Boolean =
        enabled && context.getSystemService(DevicePolicyManager::class.java)
            ?.isDeviceOwnerApp(context.packageName) == true

    fun locked(context: Context): Boolean =
        enabled && context.getSystemService(ActivityManager::class.java)
            ?.lockTaskModeState == ActivityManager.LOCK_TASK_MODE_LOCKED

    fun errorMessage(): String? = policyError

    fun enter(activity: Activity) {
        if (!activated(activity) || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        if (activity.getSystemService(KeyguardManager::class.java)?.isDeviceLocked == true) return
        val policy = activity.getSystemService(DevicePolicyManager::class.java) ?: return
        try {
            if (!configured) {
                val admin = ComponentName(activity, LomaKioskAdmin::class.java)
                val home = IntentFilter(Intent.ACTION_MAIN).apply {
                    addCategory(Intent.CATEGORY_HOME)
                    addCategory(Intent.CATEGORY_DEFAULT)
                }
                policy.setLockTaskPackages(admin, arrayOf(activity.packageName))
                policy.setLockTaskFeatures(admin, DevicePolicyManager.LOCK_TASK_FEATURE_BLOCK_ACTIVITY_START_IN_TASK)
                policy.addUserRestriction(admin, UserManager.DISALLOW_CREATE_WINDOWS)
                policy.addPersistentPreferredActivity(admin, home, ComponentName(activity, activity.javaClass))
                configured = true
            }
            if (!locked(activity) && policy.isLockTaskPermitted(activity.packageName)) {
                activity.startLockTask()
            }
            policyError = null
        } catch (error: RuntimeException) {
            policyError = "O Android desta placa não conseguiu ativar o modo quiosque."
            Log.w("LomaKiosk", "Falha na política do dispositivo: " + error.javaClass.simpleName)
        }
    }
}
