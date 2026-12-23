export type ModuleId =
  'desk' | 'recall' | 'policy' | 'access' | 'console' | 'records'

/** The Convoy modules in the order the page presents them. */
export const MODULES: Array<{
  id: ModuleId
  name: string
  question: string
  body: string
}> = [
  {
    id: 'desk',
    name: 'Desk',
    question: 'Where does the work happen?',
    body: 'A work system built for agents and people from the start. Agents do the work and people approve it, or people do it and an agent checks it. SLAs are tracked, and customers can follow their own requests.',
  },
  {
    id: 'recall',
    name: 'Recall',
    question: 'What does the company know?',
    body: 'One second brain for the whole company: policies, procedures, documents, tickets and who did what. It is shared across teams, and everyone sees only what they may see.',
  },
  {
    id: 'policy',
    name: 'Policy',
    question: 'What may an agent do, and where may data go?',
    body: 'Limits, approvals and data rules in one place. Some actions go through, some wait for a person, and private data goes only where you allow it.',
  },
  {
    id: 'access',
    name: 'Access',
    question: 'Who is it, and what may they do?',
    body: 'Sign-in with the accounts you already have, and scopes for what each person and each agent may see and do. Give an agent rights of its own, or let it work with the rights of the person it helps.',
  },
  {
    id: 'console',
    name: 'Console',
    question: 'What did it do, and why?',
    body: 'Follow every run as it happens, step by step, with the reason. See what your agents cost and how much they are used, what waits for a person and where something goes wrong. The audit trail shows who did what, and for whom.',
  },
  {
    id: 'records',
    name: 'Records',
    question: 'Where do the shared lists live?',
    body: 'Tables that people and agents keep together, with a record of who changed what.',
  },
]
