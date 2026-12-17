// Reanimated's own test bridge keeps the React Native controls mounted.
// Real frame times, press feedback and platform behavior require installed builds.
const { jest: testRuntime } = require('@jest/globals');
testRuntime.mock('react-native-reanimated', () => testRuntime.requireActual('react-native-reanimated/mock'));
