/**
 * Windows Home wheel routing (Metro redirects the shared
 * src/utils/homeScroll contract here; Android keeps the no-op).
 *
 * Native ticks arrive from the main window subclass through the
 * LomaTunesHomeScroll TurboModule, only while App.js has marked
 * the Home route active. Geometry is cached in refs from layout
 * callbacks, offsets live in refs, and scrolling is scrollTo /
 * scrollToOffset with animated:false — no setState, no timers and
 * no render per tick, so playing music pays nothing for this.
 */
import {useCallback, useEffect, useRef} from 'react';

import NativeLomaTunesHomeScroll from '../specs/NativeLomaTunesHomeScroll';
import {resolveHomeWheel, resolveHomeKey} from '../navigation/homeWheelScroll.cjs';

export default function useHomeScroll({navigation, pageRef, pageOffsetRef, activeShelfIds}) {
  const pageGeometryRef = useRef({x: 0, y: 0, width: 0, height: 0, contentHeight: 0});
  const shelvesRef = useRef(new Map());
  const activeShelfIdsRef = useRef(activeShelfIds || []);
  activeShelfIdsRef.current = activeShelfIds || [];
  const focusedRef = useRef(true);

  const geometry = useCallback(() => ({
    page: {...pageGeometryRef.current, offset: pageOffsetRef.current || 0},
    shelves: activeShelfIdsRef.current
      .map(id => shelvesRef.current.get(id))
      .filter(Boolean)
      .map(shelf => ({
        id: shelf.id,
        y: shelf.y,
        height: shelf.height,
        offset: shelf.offsetRef.current || 0,
        contentWidth: shelf.contentWidth,
        viewportWidth: shelf.viewportWidth,
      })),
  }), [pageOffsetRef]);

  const apply = useCallback(result => {
    if (!result || result.type === 'none') return false;
    if (result.type === 'page') {
      pageOffsetRef.current = result.offset;
      pageRef.current?.scrollTo?.({y: result.offset, animated: false});
      return true;
    }
    const shelf = shelvesRef.current.get(result.shelfId);
    if (!shelf) return false;
    shelf.offsetRef.current = result.offset;
    shelf.ref.current?.scrollToOffset?.({offset: result.offset, animated: false});
    return true;
  }, [pageOffsetRef, pageRef]);

  useEffect(() => {
    const onFocus = () => { focusedRef.current = true; };
    const onBlur = () => { focusedRef.current = false; };
    const offFocus = navigation?.addListener?.('focus', onFocus);
    const offBlur = navigation?.addListener?.('blur', onBlur);
    return () => { offFocus?.(); offBlur?.(); };
  }, [navigation]);

  // Re-arm native routing when shelves (dis)appear so their child
  // windows get subclassed for wheel forwarding.
  const shelfCount = (activeShelfIds || []).length;
  useEffect(() => {
    if (navigation?.isFocused && !navigation.isFocused()) return;
    NativeLomaTunesHomeScroll?.setHomeActive?.(true)?.catch?.(() => {});
  }, [shelfCount, navigation]);

  useEffect(() => {
    const emitter = NativeLomaTunesHomeScroll?.onHomeWheel;
    if (!emitter || typeof emitter.addListener !== 'function') return undefined;
    const subscription = emitter.addListener(payload => {
      // Ask navigation directly: the focus/blur listener pair can
      // miss the refocus after the Player modal closes, which left
      // focusedRef false and killed Home scrolling for the session
      // (Davi, 0.6.5). Native already gates ticks to the Home route.
      if (navigation?.isFocused && !navigation.isFocused()) return;
      let event = null;
      try { event = JSON.parse(payload); } catch (_) { return; }
      apply(resolveHomeWheel(event, geometry()));
    });
    return () => subscription?.remove?.();
  }, [apply, geometry]);

  // PageUp/PageDown/Home/End/arrows: App.js keyboard shell calls
  // this only on the Home route and never while editing text.
  useEffect(() => {
    const handler = key => {
      if (navigation?.isFocused && !navigation.isFocused()) return false;
      return apply(resolveHomeKey(key, geometry()));
    };
    global.__lomaHomeScrollKey = handler;
    return () => {
      if (global.__lomaHomeScrollKey === handler) {
        global.__lomaHomeScrollKey = null;
      }
    };
  }, [apply, geometry]);

  const pageLayout = useCallback(event => {
    const {width, height} = event?.nativeEvent?.layout || {};
    if (width) pageGeometryRef.current.width = width;
    if (height) pageGeometryRef.current.height = height;
    // Pointer ticks carry client DIP coordinates; cache where the
    // page sits in the window so shelf hit-testing lines up.
    pageRef.current?.measureInWindow?.((x, y, measuredWidth, measuredHeight) => {
      if (Number.isFinite(x)) pageGeometryRef.current.x = x;
      if (Number.isFinite(y)) pageGeometryRef.current.y = y;
      if (measuredWidth) pageGeometryRef.current.width = measuredWidth;
      if (measuredHeight) pageGeometryRef.current.height = measuredHeight;
    });
  }, [pageRef]);

  const pageContentSize = useCallback((_width, height) => {
    if (height) pageGeometryRef.current.contentHeight = height;
  }, []);

  const shelfProps = useCallback((id, external = {}) => {
    let shelf = shelvesRef.current.get(id);
    if (!shelf) {
      shelf = {
        id, y: 0, height: 0, contentWidth: 0, viewportWidth: 0,
        ref: external.ref || {current: null},
        offsetRef: external.offsetRef || {current: 0},
      };
      shelvesRef.current.set(id, shelf);
    } else {
      if (external.ref) shelf.ref = external.ref;
      if (external.offsetRef) shelf.offsetRef = external.offsetRef;
    }
    return {
      sectionProps: {
        onLayout: event => {
          const {y, height} = event?.nativeEvent?.layout || {};
          if (Number.isFinite(y)) shelf.y = y;
          if (height) shelf.height = height;
        },
      },
      listProps: {
        ref: shelf.ref,
        onLayout: event => {
          const {width} = event?.nativeEvent?.layout || {};
          if (width) shelf.viewportWidth = width;
        },
        onContentSizeChange: width => {
          if (width) shelf.contentWidth = width;
        },
        onScroll: event => {
          shelf.offsetRef.current = event.nativeEvent.contentOffset.x;
        },
        scrollEventThrottle: 16,
      },
    };
  }, []);

  return {pageLayout, pageContentSize, shelfProps};
}
