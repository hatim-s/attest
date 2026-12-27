import type { ShellBreadcrumb, ShellTarget } from '../../shell/navigation.js';

/**
 * The browser tab's title: the page first, since tabs cut the end, then what it belongs to.
 * "order-status | Run 86D853 | support | support-bot | Tasdiq".
 */
const pageTitle = (
  current: ShellTarget | null,
  breadcrumbs: readonly Pick<ShellBreadcrumb, 'label'>[],
): string => {
  if (current === null) return 'Page not found | Tasdiq';

  if (current.kind === 'projects') return 'All projects | Tasdiq';

  // Every trail starts at All projects, which names nothing about the page.
  const labels = breadcrumbs.slice(1).map((crumb) => crumb.label);

  // The Runs tab is the eval's own crumb, and a case's history would read like its page in a run.
  const own = current.kind === 'runs' ? ['Runs'] : current.kind === 'case' ? ['History'] : [];

  return [...own, ...labels.reverse(), 'Tasdiq'].join(' | ');
};

export { pageTitle };
