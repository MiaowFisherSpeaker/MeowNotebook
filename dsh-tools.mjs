export const name = 'meownotebook-headless-tools';
export const inject = ['tools', 'agents'];

export function apply(ctx, config) {
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.tools.restrict({ allow: config.allowed });
  });
}
