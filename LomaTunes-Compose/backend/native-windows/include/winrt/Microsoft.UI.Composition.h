#pragma once
// PlayerEngine.h includes this header for the React Native Fabric video
// view, but the engine itself uses no Microsoft.UI.Composition types.
// The Compose bridge renders through Windows.UI.Composition instead, so
// it does not need the Windows App SDK headers or runtime.
