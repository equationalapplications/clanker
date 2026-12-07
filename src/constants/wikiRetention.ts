/**
 * Local event retention in days (`pruneEventsAfter` in wikiService). Also the cut-off for
 * events arriving from the cloud (`fromCloudBundle`): the server returns 30 days of events,
 * so without it every event the device already pruned between this age and 30 days would
 * be re-imported on each sync.
 */
export const WIKI_PRUNE_EVENTS_AFTER_DAYS = 14
