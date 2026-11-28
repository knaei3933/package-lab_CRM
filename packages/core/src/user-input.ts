/**
 * The one count of a user's display name. The API refuses a longer name and the
 * Web says the limit before it sends one (p7/polish fix 1, review L-3), so both
 * call this function: the two cannot drift apart.
 *
 * Code points, like the customer name and the project name (p7/polish D23): an
 * emoji or 𠮷 is one, a base letter plus a combining mark is two. The caller
 * trims first (both do), so surrounding whitespace is never counted.
 */
export const DISPLAY_NAME_MAX = 64;

export function displayNameLength(value: string): number {
  return [...value].length;
}
