// Metro/React Native CLI does not perform Expo's EXPO_PUBLIC_* inlining.
// Inline only the public Firebase client configuration named by the task,
// from the build environment. Missing values become undefined (never a
// fake credential), so builds succeed before Davi registers the GitHub
// variables/secrets and the app reports Firebase as not configured.
const ALLOWED = new Set([
  'EXPO_PUBLIC_FIREBASE_API_KEY',
  'EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN',
  'EXPO_PUBLIC_FIREBASE_PROJECT_ID',
  'EXPO_PUBLIC_FIREBASE_APP_ID',
]);

module.exports = function inlinePublicEnvPlugin({types: t}) {
  return {
    name: 'lomatunes-inline-public-env',
    visitor: {
      MemberExpression(path) {
        const {object, property, computed} = path.node;
        if (computed || !t.isMemberExpression(object)) return;
        if (!t.isIdentifier(object.object, {name: 'process'})) return;
        if (!t.isIdentifier(object.property, {name: 'env'})) return;
        if (!t.isIdentifier(property) || !ALLOWED.has(property.name)) return;
        const value = process.env[property.name];
        path.replaceWith(
          value == null || value === ''
            ? t.identifier('undefined')
            : t.stringLiteral(value),
        );
      },
    },
  };
};
module.exports.ALLOWED = ALLOWED;
