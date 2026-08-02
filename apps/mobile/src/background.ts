/**
 * Sending taps without the app being opened.
 *
 * This is stage one of the drain triggers in `architecture.md` §8.1, and it is
 * the cheap half on purpose: `expo-background-task` is `WorkManager` underneath,
 * so there is no native code here and nothing new on the tap's critical path.
 *
 * **Android will not run this more often than every 15 minutes**, and treats even
 * that as a suggestion it is free to defer on a dozing phone. That is the whole
 * bargain: the buzz and the notification are immediate because they are local,
 * and the server finding out is eventually. Closing that gap needs a one-off
 * expedited job fired from the tap itself, which needs a native module — the
 * escalation the design left for when the delay actually becomes annoying.
 *
 * The task body is deliberately nothing but a call to `syncNow`. Everything it
 * could get wrong — ingesting twice, sending twice, retrying too fast — is
 * already decided in code that runs the same way when a person presses the
 * button.
 */

import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import { syncNow } from './sync';

export const SYNC_TASK = 'nfc-tags.sync';

/** Android's floor. Asking for less does not get less. */
const INTERVAL_MINUTES = 15;

// Registered at module scope because the task has to be defined before the OS
// can hand work to it — including on a cold start where JS is only running
// because the job fired.
TaskManager.defineTask(SYNC_TASK, async () => {
  try {
    const outcome = await syncNow();
    // `Failed` tells the scheduler this run achieved nothing, which is what
    // being offline is. It backs off rather than retrying into a dead radio.
    return outcome.sent > 0 || outcome.remaining === 0
      ? BackgroundTask.BackgroundTaskResult.Success
      : BackgroundTask.BackgroundTaskResult.Failed;
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

/**
 * Idempotent: registering an already-registered task replaces it rather than
 * stacking, so calling this on every launch is correct and cheap.
 *
 * Never throws. A phone that refuses background work — battery saver, a
 * manufacturer's own killer — still has a working app, just a lazier one.
 */
export async function ensureBackgroundSync(): Promise<boolean> {
  try {
    await BackgroundTask.registerTaskAsync(SYNC_TASK, {
      minimumInterval: INTERVAL_MINUTES,
    });
    return true;
  } catch {
    return false;
  }
}
