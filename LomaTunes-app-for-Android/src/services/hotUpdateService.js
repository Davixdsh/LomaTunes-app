/**
 * Hot update is LomaTunes Testing on Windows only (Davi 2026-12-24).
 * Android and the main Windows app get this unavailable stub; Metro
 * redirects this module to the real Windows adapter in Testing builds
 * (see LomaTunes-app-for-Windows/metro.config.js), and even there the
 * identity gate keeps it hidden outside Testing.
 */
export function isHotUpdateAvailable() { return false; }
export async function ackHotUpdateBoot() {}
export async function getHotUpdateStatus() { return null; }
export async function getInstalledHotUpdateLine() { return ''; }
export async function checkAndApplyHotUpdate() { return {kind: 'unavailable'}; }
export async function checkForUpdates() { return {kind: 'unavailable'}; }
export async function applyCheckedUpdate() { return {kind: 'unavailable'}; }
export async function rollbackHotUpdate() { return {kind: 'unavailable'}; }
export async function restartForHotUpdate() {}
