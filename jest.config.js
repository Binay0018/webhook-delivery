// Jest config files are CommonJS; next/jest documents this require form.
/* eslint-disable @typescript-eslint/no-require-imports */
const nextJest = require("next/jest.js");

const createJestConfig = nextJest({
  // Loads next.config.ts and .env files for the test environment.
  dir: "./",
});

/** @type {import("jest").Config} */
const customJestConfig = {
  testEnvironment: "node",
  setupFiles: ["<rootDir>/tests/setup-test-db.js"],
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/src/$1",
  },
  testPathIgnorePatterns: [
    "<rootDir>/.next/",
    "<rootDir>/node_modules/",
    "<rootDir>/dist/",
  ],
  collectCoverageFrom: [
    "src/**/*.{ts,tsx}",
    "!src/app/**",
    "!src/generated/**",
  ],
};

module.exports = createJestConfig(customJestConfig);
