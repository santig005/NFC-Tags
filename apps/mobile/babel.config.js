// `babel-preset-expo` is a direct devDependency even though `expo` already
// depends on it. Babel resolves a preset named as a string relative to the
// working directory, and the release bundle runs from Gradle rather than from
// here — under pnpm that reaches a directory where the transitive copy is not
// visible, and the build fails with "Cannot find module".
module.exports = function (api) {
  api.cache(true);
  return { presets: ['babel-preset-expo'] };
};
