package dev.nfctags.mobile

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

/**
 * Hands `HealthConnectModule` to React Native.
 *
 * Registered by `plugins/withSpikes.js`, which inserts one line into the
 * generated `MainApplication.kt`. That file is build output and its package list
 * is a `by lazy` on the base class, so a subclass cannot append to it without
 * re-declaring the whole React host — which is the thing `InstrumentedApplication`
 * exists to avoid re-declaring. Patching the generated file at prebuild is the
 * cheaper of the two, and it is what every other native edit here already does.
 */
class HealthConnectPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
    listOf(HealthConnectModule(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
