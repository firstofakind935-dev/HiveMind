/** Types shared by the app and the page. */
/** With the default model we don't know which one runs, so offer only what every model takes. */
export const sharedEfforts = (models) => (models[0]?.efforts ?? []).filter((e) => models.every((m) => m.efforts.includes(e)));
export const NO_PAGE = { url: '', title: '', loading: false, back: false, forward: false, problem: '' };
const NO_SPACE_NAME = /^([\p{L}\d-]+\.)+\p{L}{2,}\.?(:\d+)?([/?#]|$)/u;
const ON_THIS_NETWORK = /^(localhost|[\d.]+\.\d+|\[[\da-f:]+\]|[\w-]+(?=:\d))(:\d+)?([/?#]|$)/i;
/** What somebody typed in the address bar, as an address. Anything that isn't one becomes a search. */
export function webAddress(typed) {
    const t = typed.trim();
    if (/^https?:\/\//i.test(t))
        return t;
    if (ON_THIS_NETWORK.test(t))
        return `http://${t}`;
    return NO_SPACE_NAME.test(t) ? `https://${t}` : `https://duckduckgo.com/?q=${encodeURIComponent(t)}`;
}
