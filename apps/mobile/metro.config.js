const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);

// The workspace packages live outside this directory, so Metro has to watch the
// repository root or a change in `packages/client` never invalidates the bundle.
config.watchFolders = [workspaceRoot];

// Both are needed and neither is enough: the app's own dependencies resolve from
// here, and pnpm's virtual store lives at the root.
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

// Note what is deliberately *not* set: `disableHierarchicalLookup`. The usual
// monorepo recipe turns it off, and that recipe assumes hoisting. Under pnpm a
// dependency resolves its own dependencies from the `node_modules` directory
// beside it, so walking up the tree is exactly what has to keep working.

module.exports = config;
