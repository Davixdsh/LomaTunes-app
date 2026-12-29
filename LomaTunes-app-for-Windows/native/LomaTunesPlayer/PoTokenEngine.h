#pragma once
// Anonymous PO-token minting in an isolated hidden WebView2
// (Davi, 2026-12-29).
//
// Per-profile rule: a profile logged in to the person's own
// account uses the account route and NEVER generates an anonymous
// token (Mint refuses before any window exists). A logged-out
// profile mints in its own hidden WebView2: dedicated user-data
// folder per LomaTunes profile, no account cookies, no web/OAuth
// session, navigation pinned to www.youtube.com. The minter
// (bgutils-js 4.0.3, MIT, vendored) lives in that page; minting is
// per video, on demand. Switching profiles tears the controller
// down and recreates it on the other profile's folder, so visitor
// identity and token never cross profiles. Forgetting a profile
// deletes its folder.
//
// The token value crosses only to the JS caller that immediately
// hands it to Python storage for the same profile; it is never
// logged here (route/profile/stage only).
#include <functional>
#include <string>

namespace lomatunes {

// Async: done receives JSON {success, token?, visitor?, code?,
// error?}. loggedIn=true refuses with PO_TOKEN_ACCOUNT_ROUTE.
void MintPoToken(std::string profileId, std::string videoId,
                 bool loggedIn,
                 std::function<void(std::string)> done);

// Async: closes the mint surface if it belongs to this profile
// and deletes the profile's isolated folder. done receives JSON.
void ForgetPoTokenProfile(std::string profileId,
                          std::function<void(std::string)> done);

}  // namespace lomatunes
