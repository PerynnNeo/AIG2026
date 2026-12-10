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
const extraWords = [[11, "Help"], [12, "Stop"], [13, "More"]];
const extraPhrases = [
  [14, "I need a break"],
  [15, "Please say that again"],
  [16, "Where is the toilet?"]
];
const dailyWords = [[17, "Wait"], [18, "Ready"], [19, "Finished"]];
const dailyPhrases = [
  [20, "I have a question"],
  [21, "Please call my family"],
  [22, "I would like to order"]
];
const numberWords = [[23, "One"], [24, "Two"], [25, "Three"]];
export const CURRENT_PLAN_VERSION = 6;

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
const previousSteps = [
  ...readings("phrase", [...originalPrompts.slice(0,2), ...everydayWords, ...originalPrompts.slice(2)]),
  ...paragraph
];
const extraPractice = readings("phrase", [...extraWords, ...extraPhrases])
  .map(step => ({...step, block: "extra"}));
const versionThreeSteps = [
  ...readings("phrase", [...originalPrompts.slice(0,2), ...everydayWords, ...extraWords,
    ...originalPrompts.slice(2), ...extraPhrases]),
  ...paragraph
];
const dailyPractice = readings("phrase", [...dailyWords, ...dailyPhrases])
  .map(step => ({...step, block: "daily"}));
function fullPlan(words) {
  return [
  ...readings("phrase", [...originalPrompts.slice(0,2), ...everydayWords, ...extraWords, ...words,
    ...originalPrompts.slice(2), ...extraPhrases, ...dailyPhrases]),
  ...paragraph
  ];
}
const versionFourSteps = fullPlan(dailyWords);
const versionFiveSteps = fullPlan(numberWords);
const numberPractice = readings("phrase", numberWords).map(step => ({...step, block: "numbers"}));
const finalNumbers = singleRound([...numberWords, [26,"Four"], [27,"Five"]]);
function singleRound(lines) {
  return lines.map(([id,text]) => ({id:`phrase-${id}-1`, kind:"phrase", round:1, text, block:"final"}));
}
export const ONBOARDING_STEPS = [...versionFourSteps, ...finalNumbers];
export const ALL_READING_IDS = new Set([...ONBOARDING_STEPS, ...versionFiveSteps].map(step => step.id));

function withNumbers(plan, account) {
  if (account.totalSteps === plan.length) return plan;
  // Keep the old ending for accounts that have already saved its second-round numbers.
  return [...plan, ...(account.totalSteps === 56 || account.planVersion < 0 ? numberPractice : finalNumbers)];
}

export function stepsForAccount(account) {
  // A still-running older server only accepts the original eighteen steps.
  if (!account?.planVersion && account?.totalSteps === oldSteps.length) return oldSteps;
  const version = Math.abs(account?.planVersion);
  if (version === 1 || version === 2) {
    const prior = version === 1 ? extendedOldSteps : previousSteps;
    // Older servers advertise the exact number of readings they accept.
    if (account.totalSteps === prior.length) return prior;
    const expanded = [...prior, ...extraPractice];
    return account.totalSteps === expanded.length ? expanded : withNumbers([...expanded, ...dailyPractice], account);
  }
  if (version === 3)
    return account.totalSteps === versionThreeSteps.length ? versionThreeSteps : withNumbers([...versionThreeSteps, ...dailyPractice], account);
  if (version === 4) return withNumbers(versionFourSteps, account);
  if (version === 5) return account.totalSteps === 50 ? versionFiveSteps :
    [...versionFiveSteps, ...singleRound([...dailyWords, [26,"Four"], [27,"Five"]])];
  return ONBOARDING_STEPS;
}
