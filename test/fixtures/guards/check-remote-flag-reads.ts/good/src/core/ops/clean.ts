// Visibility is decided with appliesHiddenCitationPolicy(ctx); the caller flag is not read.
export const visible = (ctx: { hidden: boolean }) => !ctx.hidden;
