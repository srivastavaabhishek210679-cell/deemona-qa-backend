/** The tools Deemona QA connects to, what each needs, and what it can do. */
export type Category = 'dev' | 'cicd' | 'communication' | 'testing' | 'notifications' | 'custom';
export const CATEGORY_LABEL: Record<Category, string> = {
  dev: 'Dev & Test Management', cicd: 'CI/CD & Automation', communication: 'Communication', testing: 'Test Management', notifications: 'Notifications', custom: 'Custom & API',
};
export interface Field { key: string; label: string; required?: boolean; placeholder?: string; help?: string; kind?: 'url' | 'text' | 'list' }
export interface Provider {
  id: string; name: string; category: Category; description: string;
  /** Configured elsewhere in Deemona QA (Notifications, the server) rather than here. */
  managed?: 'notifications' | 'server' | 'tokens';
  auth: ('token' | 'oauth')[];
  fields: Field[];
  /** The secret's label and how to get one with the least access. */
  secret?: { label: string; help: string };
  can: ('issues' | 'attach' | 'comment' | 'transition' | 'pull_status' | 'stories' | 'results' | 'sms' | 'events' | 'ci')[];
}

export const PROVIDERS: Provider[] = [
  {
    id: 'jira', name: 'Jira', category: 'dev', description: 'Defect & issue management', auth: ['token', 'oauth'],
    fields: [
      { key: 'baseUrl', label: 'Instance URL', required: true, kind: 'url', placeholder: 'https://yourcompany.atlassian.net' },
      { key: 'email', label: 'Account email (API token sign-in)', placeholder: 'qa-bot@yourcompany.com', help: 'Use a dedicated Jira account that can only create and edit issues in the QA projects.' },
      { key: 'projectKey', label: 'Project key', required: true, placeholder: 'FIN' },
      { key: 'issueType', label: 'Issue type', placeholder: 'Bug' },
      { key: 'doneTransition', label: 'Move to this status when the case passes again (optional)', placeholder: 'Ready for QA' },
      { key: 'storiesJql', label: 'User stories to pull (JQL, optional)', placeholder: 'project = FIN AND issuetype = Story AND status != Done' },
    ],
    secret: { label: 'API token', help: 'Create one at id.atlassian.com › Security › API tokens, signed in as the dedicated QA account.' },
    can: ['issues', 'attach', 'comment', 'transition', 'pull_status', 'stories'],
  },
  {
    id: 'github', name: 'GitHub', category: 'dev', description: 'Code, issues & Actions', auth: ['token'],
    fields: [
      { key: 'repo', label: 'Repository', required: true, placeholder: 'owner/repository' },
      { key: 'baseUrl', label: 'API URL (GitHub Enterprise only)', kind: 'url', placeholder: 'https://api.github.com' },
      { key: 'labels', label: 'Labels for new issues', kind: 'list', placeholder: 'bug, qa' },
    ],
    secret: { label: 'Fine-grained access token', help: 'Create a fine-grained token for this one repository with only "Issues: read and write". Avoid classic tokens: they reach every repository.' },
    can: ['issues', 'comment', 'pull_status'],
  },
  {
    id: 'gitlab', name: 'GitLab', category: 'dev', description: 'Code, issues & CI/CD', auth: ['token'],
    fields: [
      { key: 'baseUrl', label: 'GitLab URL', kind: 'url', placeholder: 'https://gitlab.com' },
      { key: 'project', label: 'Project (path or ID)', required: true, placeholder: 'group/project' },
      { key: 'labels', label: 'Labels for new issues', kind: 'list', placeholder: 'bug, qa' },
    ],
    secret: { label: 'Project access token', help: 'Create a project access token with the "api" scope and the Reporter role, for this project only.' },
    can: ['issues', 'comment', 'pull_status'],
  },
  {
    id: 'azure', name: 'Azure DevOps', category: 'cicd', description: 'Boards, pipelines & work items', auth: ['token'],
    fields: [
      { key: 'organization', label: 'Organization', required: true, placeholder: 'yourcompany' },
      { key: 'project', label: 'Project', required: true, placeholder: 'Finance OS' },
      { key: 'workItemType', label: 'Work item type', placeholder: 'Bug' },
    ],
    secret: { label: 'Personal access token', help: 'Create a token for this organization with only "Work Items: Read & write". Pipelines start runs with a Deemona QA access token (REST API).' },
    can: ['issues', 'comment', 'pull_status', 'ci'],
  },
  {
    id: 'jenkins', name: 'Jenkins', category: 'cicd', description: 'CI/CD & test execution', auth: ['token'],
    fields: [
      { key: 'baseUrl', label: 'Jenkins URL', required: true, kind: 'url', placeholder: 'https://jenkins.yourcompany.com' },
      { key: 'username', label: 'User', required: true, placeholder: 'qa-bot' },
    ],
    secret: { label: 'API token', help: 'Create an API token for a Jenkins user that can only read jobs. Jenkins starts Deemona QA runs with a Deemona QA access token (REST API).' },
    can: ['ci'],
  },
  { id: 'slack', name: 'Slack', category: 'communication', description: 'Team chat & alerts', managed: 'notifications', auth: [], fields: [], can: ['events'] },
  { id: 'teams', name: 'Microsoft Teams', category: 'communication', description: 'Collaboration & alerts', managed: 'notifications', auth: [], fields: [], can: ['events'] },
  {
    id: 'testrail', name: 'TestRail', category: 'testing', description: 'Test management & results', auth: ['token'],
    fields: [
      { key: 'baseUrl', label: 'TestRail URL', required: true, kind: 'url', placeholder: 'https://yourcompany.testrail.io' },
      { key: 'username', label: 'User email', required: true, placeholder: 'qa-bot@yourcompany.com' },
      { key: 'projectId', label: 'Project ID', required: true, placeholder: '12' },
      { key: 'suiteId', label: 'Suite ID (if the project has several)', placeholder: '3' },
    ],
    secret: { label: 'API key', help: 'Create an API key in My Settings › API Keys for a TestRail user who can add runs and results only.' },
    can: ['results'],
  },
  {
    id: 'twilio', name: 'Twilio', category: 'notifications', description: 'SMS alerts on failures', auth: ['token'],
    fields: [
      { key: 'accountSid', label: 'Account SID', required: true, placeholder: 'AC…' },
      { key: 'from', label: 'From number', required: true, placeholder: '+1415…' },
      { key: 'to', label: 'Send to (numbers)', required: true, kind: 'list', placeholder: '+9198…, +9199…' },
    ],
    secret: { label: 'Auth token (or API key secret)', help: 'An API key with the Standard type is safer than the main auth token, and can be revoked on its own.' },
    can: ['sms'],
  },
  { id: 'email', name: 'Email', category: 'notifications', description: 'Email alerts and reports', managed: 'server', auth: [], fields: [], can: ['events'] },
  {
    id: 'webhook', name: 'Webhooks', category: 'custom', description: 'Signed events to your URL', auth: ['token'],
    fields: [{ key: 'url', label: 'Endpoint URL', required: true, kind: 'url', placeholder: 'https://hooks.yourcompany.com/deemona' }],
    can: ['events'],
  },
  { id: 'rest_api', name: 'REST API', category: 'custom', description: 'Start runs from CI with access tokens', managed: 'tokens', auth: [], fields: [], can: ['ci'] },
];

export const PROVIDER = Object.fromEntries(PROVIDERS.map((p) => [p.id, p])) as Record<string, Provider>;

/** Options for what an integration does, shown as switches. */
export interface SyncOptions {
  pushDefects: boolean; autoIssueOnFailure: boolean; updateOnPass: boolean; attachEvidence: boolean;
  pullStatus: boolean; results: boolean; stories: boolean; events: string[];
}
export const DEFAULT_SYNC: SyncOptions = { pushDefects: true, autoIssueOnFailure: false, updateOnPass: true, attachEvidence: true, pullStatus: true, results: true, stories: false, events: ['run.failed', 'defect.created'] };
