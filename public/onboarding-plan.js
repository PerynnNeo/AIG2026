// IDs are stored with confirmed takes. Keep them stable across releases.
const prompts = [
  "Hello",
  "Water",
  "Hello, my name is",
  "Could you pass that to me?",
  "Give me a moment",
  "Thank you for listening"
];

export const PARAGRAPH = [
  "This morning I opened the window.",
  "A bird was singing in the garden.",
  "I sat down to enjoy the quiet."
];

function readings(kind, lines) {
  return [1, 2].flatMap(round => lines.map((text, index) => ({
    id: kind + "-" + (index + 1) + "-" + round, kind, round, text
  })));
}

export const ONBOARDING_STEPS = [
  ...readings("phrase", prompts), ...readings("paragraph", PARAGRAPH)
];
