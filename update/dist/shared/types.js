/** Types shared by the app and the page. */
/** With the default model we don't know which one runs, so offer only what every model takes. */
export const sharedEfforts = (models) => (models[0]?.efforts ?? []).filter((e) => models.every((m) => m.efforts.includes(e)));
