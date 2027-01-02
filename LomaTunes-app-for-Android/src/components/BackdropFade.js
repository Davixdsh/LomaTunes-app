/**
 * BackdropFade - LomaTunes
 *
 * Smooth gradient from a backdrop image into the page background.
 * Davi 2026-12-26: stacked alpha bands still showed horizontal
 * lines on the playlist and artist-profile pages (band edges and
 * sub-pixel rounding on Windows), so this is now ONE stretched
 * gradient image: a 1x512 PNG whose alpha follows a smoothstep
 * curve from transparent to the #121212 page background. The
 * renderer interpolates it, so there are no band edges at all.
 * No gradient library ships in the bundle; the PNG is 559 bytes.
 *
 * Davi 2026-12-27: the artist banner showed no gradient. The
 * fade relied on left/right alone to stretch a 1px-wide image
 * and on sibling order to paint over the hero photo; it now
 * carries an explicit full width and zIndex, and a reversed
 * (top) fade anchors to the top instead of fighting the base
 * bottom anchor with an undefined override.
 */
import React from 'react';
import { Image, StyleSheet } from 'react-native';

const GRADIENT_PNG =
  'data:image/png;base64,'
  + 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAIACAYAAABD1gYFAAAB9klEQVR42qXEU4xdARiF0Vtbt7Zt2zamtm17atu2prZt27Ztt9kvX/In52QymfWwPF6v1+MJZEECXFD/C+ZWcLdCuBXSoVAOhbaFsYV1KJwtvC0CRbRFskWmKDYvRbVFo+gUwxaTYlFsikNxKR7FpwSUkBJRYkpCSSkZJacUlFKlotSUhtKqdJSeMlBGlYkyUxaVlbKp7JSDcqpclFvlobyUT+WnAqogFVKFqYgqSsVUcSqhSlIpVZrKqLJUTpVXFaiiqkSVVRXyUVVVNaqualBNVUvVpjqqLtVT9VUDaqgaUWPVRDWlZqq5akEtVSvVmtqotqodtVcdqKPqpDpTF9VVdaPuqofqSb1Ub9WH+qp+qj/5qgFqIA1Sg9UQGqqGqeE0Qo1Uo2i0GqPG0jg1Xk2giWoSTVZT1FSapqarGTRTzVKzaY6aq+bRfLWAFqpFajEtUUtpmVquVpCfWkmr1Gq1htaqdbRebaCNapPaTFvUVtqmttMOtZN2qd20R+2lfWo/HVAH6ZA6TEfoqDpGx9UJOkmn1Gk6o87SOTqvLtBFukSX1RW6StfourpBN+kW3aY7dJfu0X16QA/pET2mJ/SUntFzemF7Sa/ote0NvbW9o/e2D7aP9Mn22fbFoa+2b7bvDv1w6Kdbv9z67dYf//sb4P4Fpv8Xf2sQoSKv4gAAAABJRU5ErkJggg==';

export default function BackdropFade({ style, reverse = false, maxAlpha = 1 }) {
  return (
    <Image
      source={{ uri: GRADIENT_PNG }}
      resizeMode="stretch"
      pointerEvents="none"
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.fade,
        reverse ? styles.fadeTop : styles.fadeBottom,
        style,
        {
          opacity: maxAlpha,
          transform: reverse ? [{ scaleY: -1 }] : undefined,
        },
      ]}
    />
  );
}

const styles = StyleSheet.create({
  fade: {
    position: 'absolute', left: 0, right: 0, width: '100%',
    zIndex: 1,
  },
  fadeBottom: { bottom: 0 },
  fadeTop: { top: 0 },
});
