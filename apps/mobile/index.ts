import { registerRootComponent } from 'expo';
import { App } from './src/App';
import { logEngineSpike } from './src/spikes/engineOnDevice';

// Spike, and temporary. It runs here rather than on the Diagnostics screen so
// the verdict reaches logcat from a plain app launch, with no UI to drive — the
// screen stays for reading it by hand. Costs a few milliseconds; delete along
// with `src/spikes/` once the architecture question is settled.
logEngineSpike();

registerRootComponent(App);
