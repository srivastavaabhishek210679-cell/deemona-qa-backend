import type { Role } from '../registry/service.js';

/** Every role, most powerful first. Built in: least privilege is the default, and nothing can widen a role. */
export const ROLES: Role[] = ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester', 'viewer'];
export const ROLE_LABEL: Record<Role, string> = {
  owner: 'Owner', admin: 'Admin', qa_manager: 'QA Manager', qa_lead: 'Test Lead', qa_engineer: 'QA Engineer', tester: 'Tester', viewer: 'Viewer',
};
export const ROLE_SUMMARY: Record<Role, string> = {
  owner: 'Everything, including admins and the workspace itself',
  admin: 'Full system access, users & role management',
  qa_manager: 'Manage teams, test runs, reports, defects; approve',
  qa_lead: 'Manage test cases, review & approve',
  qa_engineer: 'Create and edit test cases, execute tests, update results',
  tester: 'Execute tests, log defects, view reports',
  viewer: 'View-only access to tests, runs and reports',
};

/** Who may do what. The API checks these lists; the Roles tab shows them. */
export const CAN_RUN: Role[] = ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester'];
/** Write and edit cases (drafts). Approving is separate. */
export const CAN_AUTHOR: Role[] = ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer'];
export const CAN_APPROVE: Role[] = ['owner', 'admin', 'qa_manager', 'qa_lead'];
export const CAN_TEAMS: Role[] = ['owner', 'admin', 'qa_manager'];
export const CAN_MANAGE: Role[] = ['owner', 'admin'];

export const PERMISSIONS: { key: string; label: string; roles: Role[] }[] = [
  { key: 'view', label: 'View applications, cases, runs and reports', roles: ROLES },
  { key: 'run', label: 'Run tests, re-run failures, raise defects', roles: CAN_RUN },
  { key: 'author', label: 'Create, import, generate and edit test cases', roles: CAN_AUTHOR },
  { key: 'approve', label: 'Approve tests and case changes, manage applications and schedules', roles: CAN_APPROVE },
  { key: 'teams', label: 'Manage teams', roles: CAN_TEAMS },
  { key: 'users', label: 'Invite people, change roles, set access policies', roles: CAN_MANAGE },
  { key: 'admins', label: 'Make or remove admins and owners', roles: ['owner'] },
];

/** Roles a person may give (and take away): owners give any, admins give everything below admin. */
export function canAssign(actor: Role, role: Role): boolean {
  if (actor === 'owner') return true;
  if (actor === 'admin') return !['owner', 'admin'].includes(role);
  return false;
}
