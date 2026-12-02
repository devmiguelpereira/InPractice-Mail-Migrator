'use strict';

const MAX_MISSING_UIDS = 100;

/**
 * Post-copy check of one folder. Every source message must be matched by a destination message with the
 * same key (one destination copy is consumed per source message, so duplicates are counted correctly).
 * Messages above the size limit were skipped on purpose and are reported apart from real gaps.
 *
 * @param {Array<{uid:number,key:string,size:number}>} sourceMessages
 * @param {Map<string,number>} destinationKeys key -> copies held by the destination
 * @param {number} maxBytes size limit in bytes (0 = none)
 */
function compareFolder(sourceMessages, destinationKeys, maxBytes) {
  const remaining = new Map(destinationKeys);
  const result = { source: sourceMessages.length, destination: 0, matched: 0, tooLarge: 0, missing: 0, missingUids: [] };
  for (const message of sourceMessages) {
    if ((remaining.get(message.key) || 0) > 0) {
      remaining.set(message.key, remaining.get(message.key) - 1);
      result.matched += 1;
    } else if (maxBytes && message.size > maxBytes) {
      result.tooLarge += 1;
    } else {
      result.missing += 1;
      if (result.missingUids.length < MAX_MISSING_UIDS) result.missingUids.push(message.uid);
    }
  }
  result.destination = [...destinationKeys.values()].reduce((sum, count) => sum + count, 0);
  return result;
}

module.exports = { compareFolder, MAX_MISSING_UIDS };
