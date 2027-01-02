/**
 * Home wheel-scroll registration contract.
 *
 * Android (this file): no-op. Touch/remote scrolling already works
 * and nothing here may change Android behavior.
 *
 * Windows: Metro redirects this module to
 * LomaTunes-app-for-Windows/src/adapters/homeScroll.windows.js,
 * which routes native WM_MOUSEWHEEL/WM_MOUSEHWHEEL ticks (forwarded
 * by the app's own window subclass through the LomaTunesHomeScroll
 * TurboModule) to the Home page or the shelf under the pointer.
 * The RNW build ships as precompiled NuGet packages, so patching
 * react-native-windows sources never reached the installer; the
 * wheel has to be handled in code this app actually compiles.
 */
import FocusManager from '../native/FocusManager';

export default function useHomeScroll() {
  return {
    pageLayout: () => {},
    pageContentSize: () => {},
    // Preserve the refs/offset tracking Home already had for
    // remote-focus scrolling; only the wheel routing is Windows.
    shelfProps: (_id, external = {}) => ({
      sectionProps: {},
      listProps: external.ref ? {
        ref: external.ref,
        onScroll: (event) => {
          FocusManager.trackScroll(external.ref, external.offsetRef, event, 'horizontal');
        },
        scrollEventThrottle: 16,
      } : {},
    }),
  };
}
