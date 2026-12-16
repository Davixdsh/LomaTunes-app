# LomaTunes — search suggestions with YTMusicAPI

## Implementation

The search screen now queries YouTube Music's public suggestions while the user types. The integration uses the `ytmusicapi==1.11.5` dependency that was already declared in the project and installed by Chaquopy; no duplicate dependency was added.

Flow:
1. The search field waits for a short pause in typing.
2. Queries with at least two characters are forwarded to the Python module.
3. Python calls `YTMusic.get_search_suggestions()` without authentication.
4. The module returns up to six suggestions, removing empty and duplicate entries.
5. The screen presents the suggestions below the field. When one is selected, LomaTunes runs the normal search with the chosen text.
6. If the API is unavailable, the suggestions disappear silently and normal search continues to work.

## Files changed

- `python/ytdlp/search.py`: suggestion query and normalization.
- `python/ytdlp/main.py`: new `search_suggestions` action.
- `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt`: native method and execution on the catalog queue.
- `src/native/YtDlpBridge.js`: JavaScript bridge.
- `src/services/searchService.js`: suggestions API for the interface.
- `src/screens/Search.js`: debounce, suggestion list, and selection.
- `tests/test_python_search.py`: normalization, deduplication, limit, and short-query tests.

## Compatibility and limits

The existing result search and playback were not replaced. Selecting a suggestion only fills the field and calls the existing search flow. Failure of the suggestions API does not block the main search.

The library is unofficial and depends on compatibility with YouTube Music services. Suggestions are a complementary improvement, not a guarantee of continuous availability.

## Validation

The implementation was reviewed by code inspection and Python unit tests were added. No Android build or device test was run in this change.
