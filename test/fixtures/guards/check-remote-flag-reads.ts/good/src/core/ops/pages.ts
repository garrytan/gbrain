export const getPage = {
  name: 'get_page',
  handler: async (ctx: { remote?: boolean }) => (ctx.remote === false ? 'all' : 'visible'),
};
