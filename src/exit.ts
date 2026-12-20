// Exit codes, by error code, for every command. A script or an agent
// branches on the exit code for the kind of failure, and on `error.code`
// in --json for the exact one.
//
//   0  ok
//   1  refused: the template has errors, the phone or the person said no
//   2  usage or input: fix the command line or the file
//   3  setup needed: no server or phone, not logged in, an update needed
//   4  not found
//   5  timed out: the same command with a longer --wait may work; after a
//      save or release the person may have confirmed (outcome_unknown):
//      check the server before running it again
//   6  network or server error, or a limit of the server (rate, quota,
//      media_daily_limit), or previews the phone couldn't prepare before
//      a release (renders_failed, renders_missing): try again later
//   130 interrupted

export const EXIT = { ok: 0, refused: 1, usage: 2, setup: 3, notFound: 4, timeout: 5, failure: 6, interrupted: 130 } as const;

const BY_CODE: Record<string, number> = {};
const put = (exit: number, codes: string[]) => { for (const c of codes) BY_CODE[c] = exit; };

put(EXIT.refused, [
  "template_invalid", "capability_not_released", "breaking_change_not_acknowledged", "version_already_released",
  "version_not_released", "unsaved_changes", "version_mismatch", "nothing_to_release", "declined", "phone_error",
  "rendering_disabled", "sharing_disabled", "account_changed", "category_required", "media_blocked",
  "sample_missing", "sample_invalid",
]);
put(EXIT.usage, [
  "usage", "invalid_request", "not_linked", "not_owned", "file_exists", "ambiguous", "version_not_available",
  "too_large", "config_dir", "unsafe_path", "exists", "unknown_category", "media_unsupported", "media_invalid", "asset_invalid",
]);
put(EXIT.setup, [
  "not_logged_in", "invalid_token", "unauthorized", "subscription_inactive", "no_server", "no_phone", "unsupported",
  "not_signed_in", "phone_update_required", "server_update_required", "node_update_required", "display_name_required",
  "token_required", "samples_need_phone", "release_in_app",
]);
put(EXIT.notFound, ["not_found", "version_not_found", "template_not_found"]);
put(EXIT.timeout, ["timeout", "outcome_unknown"]);
put(EXIT.interrupted, ["interrupted"]);

/** The exit code for an error code; anything not listed is a network or server error (6). */
export function exitFor(code: string): number {
  return BY_CODE[code] ?? EXIT.failure;
}
