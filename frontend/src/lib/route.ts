// The view, in the URL.
//
// The view used to live only in React state, so a browser refresh dropped it
// and dumped the reader back on the ledger — including a refresh they did to
// re-read the page they were already on. Putting it in the location hash
// makes refresh keep the tab, back and forward walk the tabs, and a link
// carry the page the sender was looking at.
//
// A hash rather than a path on purpose: this is a static site on Pages, and a
// path route would 404 on refresh unless the host is told to rewrite every
// unknown path to index.html. A hash never reaches the server.
//
// A permalink may also name a plot: `#/plots?block=<block_id>`. The id is the
// record's, so it means the same plot on every device its grower signs in on,
// and it survives a rename. It is looked up under the signed-in npub, so for
// anyone else it finds nothing: a permalink is an address, not a grant. The
// address bar carries the plot only until the app has opened it — after that
// the picker says which plot is worked, and Back must not change it.

// Extension spelled out because VIEW_KEYS is a VALUE import: a type-only
// import is stripped before it ever resolves, but this one has to resolve at
// runtime, and the node test runner will not guess the extension.
import { VIEW_KEYS, type ViewKey } from "./views.ts";

export const DEFAULT_VIEW: ViewKey = "ledger";

/// Where someone with no npub starts. A stranger arriving at the bare domain
/// wants to know what this is; the ledger is a page about a farm they do not
/// have. Kept beside the default it replaces so the pair is read together.
export const GUEST_VIEW: ViewKey = "welcome";

function isView(v: string): v is ViewKey {
  return (VIEW_KEYS as readonly string[]).includes(v);
}

export interface Route {
  view: ViewKey | null;
  /// The plot a permalink asks for, or null.
  block: string | null;
}

export function routeFromHash(hash: string): Route {
  const [path = "", query = ""] = hash.replace(/^#\/?/, "").split("?", 2);
  const raw = path.trim().toLowerCase();
  return {
    view: raw && isView(raw) ? raw : null,
    // Never lower-cased: an id is matched exactly.
    block: new URLSearchParams(query).get("block")?.trim() || null,
  };
}

/// The view named by the current URL, or null if it names none.
export function viewFromHash(hash: string): ViewKey | null {
  return routeFromHash(hash).view;
}

export function hashFor(view: ViewKey, block: string | null = null): string {
  return block ? `#/${view}?block=${encodeURIComponent(block)}` : `#/${view}`;
}

/// The pages that read one plot, so a link to one should name it.
const PLOT_VIEWS: readonly ViewKey[] = [
  "plots", "ledger", "almanac", "terrain", "crops", "pests", "wildlife", "todo", "reports",
];

export function readsPlot(view: ViewKey): boolean {
  return PLOT_VIEWS.includes(view);
}

/// A link to keep in another site's page or property.
export function permalink(base: string, view: ViewKey, block: string | null = null): string {
  return base.replace(/[?#].*$/, "") + hashFor(view, readsPlot(view) ? block : null);
}

export function readView(): ViewKey {
  try {
    return viewFromHash(window.location.hash) ?? DEFAULT_VIEW;
  } catch {
    return DEFAULT_VIEW;
  }
}

/// Point the URL at a view.
///
/// Writing the same view twice is a no-op: re-selecting the tab you are on
/// should not stack history entries the back button then has to walk.
///
/// The first write REPLACES rather than pushes. Arriving with no hash, or on
/// a link naming no view, and then pushing the default would put an entry
/// behind the reader that looks identical to where they are — so their first
/// press of back would appear to do nothing. Only a deliberate change of tab
/// is worth a history entry.
///
/// `block` is a plot still waiting to be opened. It stays in the URL through
/// the sign-in gate, so a reload there does not lose it. Adding or dropping it
/// on the same view replaces the entry: it is not a change of tab.
export function writeView(view: ViewKey, block: string | null = null): void {
  try {
    const current = routeFromHash(window.location.hash);
    if (current.view === view && current.block === block) return;
    const url = hashFor(view, block);
    if ((current.view === null || current.view === view) && window.history?.replaceState) {
      window.history.replaceState(null, "", url);
    } else {
      window.location.hash = url;
    }
  } catch {
    /* A browser that refuses the hash still gets a working app. */
  }
}

/// `fallback` is what an EMPTY hash means, and it differs by who is asking:
/// a grower pressing back to the bare domain means their farm, a visitor
/// means the front door. Reading `DEFAULT_VIEW` for both sent a signed-out
/// visitor from `#/plant` to the sign-in gate on a press of the back button.
export function onRouteChange(
  cb: (view: ViewKey, block: string | null) => void, fallback: ViewKey = DEFAULT_VIEW,
): () => void {
  const handler = () => {
    const r = routeFromHash(window.location.hash);
    cb(r.view ?? fallback, r.block);
  };
  window.addEventListener("hashchange", handler);
  return () => window.removeEventListener("hashchange", handler);
}
