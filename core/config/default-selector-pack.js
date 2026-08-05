/**
 * @file The shipped default selector pack.
 *
 * ## Why this is data, not code
 *
 * Facebook serves obfuscated, frequently-rotated CSS class names (`x1i10hfl`,
 * `xjbqb8w`, …). Any selector keyed on them has a shelf life measured in weeks.
 * Keeping selectors as validated *data* means a break is fixed by editing a
 * JSON file in `userData/` — no rebuild, no reinstall, and the fix can be
 * shared as a paste between users.
 *
 * ## Strategy ordering
 *
 * Each target lists strategies most-durable-first:
 *
 * 1. **ARIA role + accessible name** — Facebook invests heavily in screen-reader
 *    support, so roles and `aria-label`s outlive class names by a wide margin.
 * 2. **Visible text** — durable within a locale, but breaks on language change.
 * 3. **Structural CSS** — `[role=…]`, `[aria-*]`, tag shape. Never obfuscated
 *    class names, which would be dead on arrival.
 *
 * {@link module:core/automation/selector-resolver} walks the chain in order and
 * promotes whichever strategy actually wins, so real-world ordering
 * self-corrects over time.
 *
 * A `/pattern/flags` string in `value` or `hasText` is compiled to a RegExp;
 * anything else is matched as a literal substring.
 *
 * @module core/config/default-selector-pack
 */

/**
 * @typedef {import('./schemas.js').selectorPackSchema} SelectorPack
 */

/** @type {Readonly<Record<string, unknown>>} */
export const DEFAULT_SELECTOR_PACK = Object.freeze({
  version: 1,
  updatedAt: '',

  navigation: {},

  checkpointSignals: {
    urlFragments: [
      '/checkpoint/',
      '/challenge/',
      '/confirmemail',
      '/recover/',
      '/two_factor',
      '/login/device-based/',
      '/security/',
    ],
    textFragments: [
      'confirm your identity',
      'we need to confirm',
      'please solve this puzzle',
      'security check',
      'enter the code',
      'two-factor',
      'suspicious activity',
      "you're temporarily blocked",
      'you are temporarily blocked',
      'temporarily restricted',
      'try again later',
      'unusual activity',
      'verify your account',
      'upload a photo of yourself',
    ],
  },

  targets: {
    /* ---------------------------------------------------------------- auth */

    loginForm: {
      description: 'The Facebook login form. Presence means we are signed out.',
      strategies: [
        { kind: 'css', value: 'form[data-testid="royal_login_form"]', note: 'Stable test id on the classic login page' },
        { kind: 'css', value: 'input[name="email"][type="text"], input#email' },
        { kind: 'role', role: 'button', value: '/^log in$/i' },
      ],
    },

    loggedInMarker: {
      description: 'An element present only when a session is active.',
      strategies: [
        { kind: 'role', role: 'navigation', value: '/facebook|main|shortcut/i' },
        { kind: 'css', value: '[aria-label="Your profile"], [aria-label="Account"]' },
        { kind: 'css', value: 'div[role="banner"] [role="button"][aria-haspopup="menu"]' },
        { kind: 'css', value: 'a[href*="/me/"], a[href*="profile.php"]' },
      ],
    },

    accountMenuButton: {
      description: 'Top-right account dropdown, used to read the display name and to log out.',
      strategies: [
        { kind: 'role', role: 'button', value: '/your profile|account|your account/i' },
        { kind: 'css', value: 'div[role="banner"] div[aria-haspopup="menu"][role="button"]' },
      ],
    },

    accountDisplayName: {
      description: 'The signed-in user\'s display name inside the account menu.',
      strategies: [
        { kind: 'css', value: 'div[role="menu"] span[dir="auto"]' },
        { kind: 'css', value: 'div[role="dialog"] strong, div[role="dialog"] h2 span' },
      ],
    },

    logoutMenuItem: {
      description: 'Log Out entry in the account dropdown.',
      strategies: [
        { kind: 'role', role: 'menuitem', value: '/log out|logout|sign out/i' },
        { kind: 'text', value: '/^log out$/i' },
      ],
    },

    /* ------------------------------------------------------- activity log */

    activityRow: {
      description: 'One entry in the Activity Log list. The unit the scanner iterates.',
      strategies: [
        { kind: 'css', value: 'div[role="main"] div[role="article"]', note: 'Preferred: each activity item is an article' },
        { kind: 'css', value: 'div[role="main"] div[data-pagelet^="AllActivity"] > div > div' },
        { kind: 'css', value: 'div[role="main"] ul[role="list"] > li' },
        { kind: 'css', value: 'div[role="main"] div[role="row"]' },
      ],
    },

    rowTimestampNode: {
      description: 'Timestamp text or attribute inside an activity row.',
      strategies: [
        { kind: 'css', value: 'abbr[data-utime]', note: 'Legacy surfaces still emit a machine-readable epoch' },
        { kind: 'css', value: 'a[href*="/posts/"] span[dir="auto"], a[href*="story_fbid"] span' },
        { kind: 'css', value: 'span[id^="jsc_c_"] a span, a[role="link"] > span > span' },
      ],
    },

    rowPermalink: {
      description: 'Anchor pointing at the post itself.',
      strategies: [
        { kind: 'css', value: 'a[href*="/posts/"]' },
        { kind: 'css', value: 'a[href*="story_fbid="]' },
        { kind: 'css', value: 'a[href*="/photo/"], a[href*="/videos/"], a[href*="fbid="]' },
        { kind: 'css', value: 'a[role="link"][href*="facebook.com"]' },
      ],
    },

    rowSnippetNode: {
      description: 'The post body preview shown inside the row.',
      strategies: [
        { kind: 'css', value: 'div[dir="auto"][style*="text-align"]' },
        { kind: 'css', value: 'div[data-ad-comet-preview="message"], div[data-ad-preview="message"]' },
        { kind: 'css', value: 'span[dir="auto"]' },
      ],
    },

    rowActionButton: {
      description: 'Per-row overflow ("…") button that opens the edit/delete menu.',
      strategies: [
        { kind: 'role', role: 'button', value: '/actions for this post|more options|edit or remove|options/i' },
        { kind: 'css', value: '[aria-haspopup="menu"][role="button"]' },
        { kind: 'css', value: 'div[aria-label*="ction"][role="button"]' },
        { kind: 'css', value: 'div[role="button"][tabindex="0"]:last-of-type' },
      ],
    },

    endOfActivityMarker: {
      description: 'Rendered when the Activity Log has no further pages.',
      strategies: [
        { kind: 'text', value: '/no more activity|end of results|no activity to show|nothing more to show/i' },
        { kind: 'css', value: 'div[role="main"] div[data-visualcompletion="loading-state"]' },
      ],
    },

    activityLoadingSpinner: {
      description: 'In-flight pagination indicator; used to wait for lazy loads.',
      strategies: [
        { kind: 'css', value: '[role="progressbar"]' },
        { kind: 'css', value: 'div[data-visualcompletion="loading-state"]' },
      ],
    },

    /* ------------------------------------------------ delete: sequential */

    menuDeleteItem: {
      description: 'Delete / Move to bin entry inside the row action menu.',
      strategies: [
        { kind: 'role', role: 'menuitem', value: '/^(delete|move to (recycle )?bin|move to trash|delete post)$/i' },
        { kind: 'role', role: 'menuitem', value: '/delete|trash|recycle bin|remove/i' },
        { kind: 'css', value: 'div[role="menu"] div[role="menuitem"]', hasText: '/delete|trash|bin|remove/i' },
        { kind: 'text', value: '/^delete$/i' },
      ],
    },

    menuMoveToBinItem: {
      description: 'Explicit "Move to Recycle bin" variant, used where Delete is absent.',
      strategies: [
        { kind: 'role', role: 'menuitem', value: '/move to (recycle )?bin|move to trash|archive/i' },
        { kind: 'css', value: 'div[role="menu"] div[role="menuitem"]', hasText: '/bin|trash|archive/i' },
      ],
    },

    confirmDialog: {
      description: 'Modal asking the user to confirm a destructive action.',
      strategies: [
        { kind: 'css', value: 'div[role="dialog"][aria-modal="true"]' },
        { kind: 'role', role: 'dialog', value: '' },
        { kind: 'css', value: 'div[role="alertdialog"]' },
      ],
    },

    confirmDeleteButton: {
      description: 'Affirmative button inside the confirmation dialog.',
      strategies: [
        { kind: 'role', role: 'button', value: '/^(delete|move|move to (recycle )?bin|confirm|ok|yes)$/i' },
        { kind: 'css', value: 'div[role="dialog"] div[role="button"]', hasText: '/delete|move|confirm|^ok$|^yes$/i' },
        { kind: 'css', value: 'div[role="dialog"] [aria-label*="elete"]' },
      ],
    },

    dialogCancelButton: {
      description: 'Dismissal control, used for recovery when an unexpected modal blocks progress.',
      strategies: [
        { kind: 'role', role: 'button', value: '/^(cancel|close|not now|no thanks|dismiss)$/i' },
        { kind: 'css', value: 'div[role="dialog"] [aria-label="Close"]' },
      ],
    },

    /* ------------------------------------------------------ delete: bulk */

    manageActivityButton: {
      description: 'Enters Facebook\'s bulk-select ("Manage activity") mode.',
      strategies: [
        { kind: 'role', role: 'button', value: '/manage (activity|posts)/i' },
        { kind: 'role', role: 'link', value: '/manage (activity|posts)/i' },
        { kind: 'text', value: '/manage activity/i' },
      ],
    },

    bulkRowCheckbox: {
      description: 'Per-row selection checkbox visible in bulk mode.',
      strategies: [
        { kind: 'role', role: 'checkbox', value: '' },
        { kind: 'css', value: 'input[type="checkbox"]' },
        { kind: 'css', value: 'div[role="checkbox"], div[aria-checked]' },
      ],
    },

    bulkActionBar: {
      description: 'Toolbar that appears once rows are selected.',
      strategies: [
        { kind: 'css', value: 'div[role="main"] div[role="toolbar"]' },
        { kind: 'text', value: '/\\d+ selected/i' },
      ],
    },

    bulkTrashButton: {
      description: 'Bulk "Move to bin" / "Delete" action in the selection toolbar.',
      strategies: [
        { kind: 'role', role: 'button', value: '/^(bin|trash|delete|move to (recycle )?bin|recycle bin)$/i' },
        { kind: 'css', value: 'div[role="toolbar"] div[role="button"]', hasText: '/bin|trash|delete/i' },
      ],
    },

    bulkSelectedCounter: {
      description: 'The "N selected" label; read back to verify the batch size.',
      strategies: [
        { kind: 'text', value: '/\\d+\\s+selected/i' },
        { kind: 'css', value: 'div[role="toolbar"] span[dir="auto"]' },
      ],
    },

    /* --------------------------------------------------------- interstitials */

    cookieBanner: {
      description: 'Cookie consent interstitial that blocks interaction in the EU.',
      strategies: [
        { kind: 'role', role: 'button', value: '/allow all cookies|accept all|only allow essential/i' },
        { kind: 'css', value: '[data-testid="cookie-policy-manage-dialog-accept-button"]' },
      ],
    },

    genericDismissButton: {
      description: 'Catch-all dismissal for "Not now" style nags.',
      strategies: [
        { kind: 'role', role: 'button', value: '/^(not now|maybe later|skip|later|no thanks|dismiss|close|got it|ok)$/i' },
        { kind: 'css', value: '[aria-label="Close"], [aria-label="Dismiss"]' },
      ],
    },

    captchaFrame: {
      description: 'CAPTCHA challenge. Presence stops the run unconditionally.',
      strategies: [
        { kind: 'css', value: 'iframe[src*="recaptcha"], iframe[title*="recaptcha" i]' },
        { kind: 'css', value: 'iframe[src*="captcha"], div[id*="captcha"]' },
        { kind: 'text', value: '/solve this puzzle|security check|prove you are human/i' },
      ],
    },

    errorToast: {
      description: 'Transient "Something went wrong" banner.',
      strategies: [
        { kind: 'text', value: '/something went wrong|couldn.t (load|delete)|try again/i' },
        { kind: 'css', value: 'div[role="alert"]' },
      ],
    },
  },
});

/**
 * Deep clone of the shipped pack. Callers mutate freely (the resolver reorders
 * strategies as it heals), so handing out the frozen original would be a bug.
 *
 * @returns {Record<string, unknown>} A mutable copy.
 */
export function cloneDefaultPack() {
  return structuredClone(DEFAULT_SELECTOR_PACK);
}
