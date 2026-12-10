// IDs are stored with confirmed takes. Keep them stable across releases.
const originalPrompts = [
  [1, "Hello"],
  [2, "Water"],
  [3, "Hello, my name is"],
  [4, "Could you pass that to me?"],
  [5, "Give me a moment"],
  [6, "Thank you for listening"]
];
const everydayWords = [[7, "Yes"], [8, "No"], [9, "Please"], [10, "Thanks"]];
export const CURRENT_PLAN_VERSION = 2;

export const PARAGRAPH = [
  "This morning I opened the window.",
  "A bird was singing in the garden.",
  "I sat down to enjoy the quiet."
];

function readings(kind, lines) {
  return [1, 2].flatMap(round => lines.map(([number, text]) => ({
    id: kind + "-" + number + "-" + round, kind, round, text
  })));
}

const paragraph = readings("paragraph", PARAGRAPH.map((text, i) => [i+1, text]));
const oldSteps = [...readings("phrase", originalPrompts), ...paragraph];
const extendedOldSteps = [...oldSteps, ...readings("phrase", everydayWords)];
export const ONBOARDING_STEPS = [
  ...readings("phrase", [...originalPrompts.slice(0,2), ...everydayWords, ...originalPrompts.slice(2)]),
  ...paragraph
];

export function stepsForAccount(account) {
  // A still-running older server only accepts the original eighteen steps.
  if (!account?.planVersion && account?.totalSteps === oldSteps.length) return oldSteps;
  return account?.planVersion === 1 ? extendedOldSteps : ONBOARDING_STEPS;
}
