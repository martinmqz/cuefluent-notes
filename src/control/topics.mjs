import { fields } from '../client/control-server.mjs';
import { normalizedText } from '../notes/markdown.mjs';
import { buildTopicPlan } from '../notes/topics.mjs';
import { targetKey } from '../processing/workspace.mjs';
import { LIBRARY_REVIEW_SCHEMA, MAX_PROTECTED, libraryArguments, relative } from './library-review.mjs';
import { comparisonCursor, comparisonPosition, invalid, items, line, object, ordinal, position, previewComparison, string } from './comparison.mjs';

const MAX_TOPICS = 64, MAX_ROUTES = 256;
const kinds = ['decision', 'action', 'conflict', 'no-change'];
const sourceFields = ['target', 'section', 'heading', 'kind', 'fact'];
const guideFields = ['query', 'guideSection', 'guideHeading'];
const target = LIBRARY_REVIEW_SCHEMA.properties.targets.items, topicName = string(128), heading = string(1024);
const { decisions, ...selection } = LIBRARY_REVIEW_SCHEMA.properties;

export const TOPIC_SCHEMA = object({
  ...selection,
  snapshot: { ...selection.snapshot, description: 'Exact snapshot from a review of this directory scope.' },
  topics: { type: 'array', maxItems: MAX_TOPICS, items: object({ name: topicName, destination: target }),
    description: 'Unique topic names and their proposed relative Markdown destinations. Topics can share one exact path.' },
  protect: { type: 'array', maxItems: MAX_PROTECTED, items: target,
    description: 'Selected notes to keep intact. Carry their protect choices into each guide comparison.' },
  routes: { type: 'array', maxItems: MAX_ROUTES, items: object({
    target, section: position, heading, kind: { type: 'string', enum: kinds }, fact: string(2048),
    topic: topicName, query: string(512), guideSection: position, guideHeading: heading,
  }, sourceFields), description: 'Decisions require an exact topic name, query, guideSection and guideHeading. Other routes may name a topic but omit those three guide fields.' },
  cursor: comparisonCursor,
}, ['projectId', 'snapshot']);

function parseTopics(values) {
  const names = new Set(), destinations = new Map();
  return items(values, MAX_TOPICS, value => {
    const row = fields(value, ['name', 'destination'], [], invalid);
    const name = line(row.name, 128), destination = relative(row.destination);
    const key = normalizedText(name), path = targetKey(destination);
    if (!key || names.has(key) || (destinations.has(path) && destinations.get(path) !== destination)) invalid();
    names.add(key);
    destinations.set(path, destination);
    return { name, destination };
  });
}

function parseProtected(values) {
  const names = new Set();
  return items(values, MAX_PROTECTED, value => {
    const name = relative(value), key = targetKey(name);
    if (names.has(key)) invalid();
    names.add(key);
    return name;
  });
}

function parseRoutes(values, topics) {
  const names = new Set(topics.map(topic => topic.name));
  return items(values, MAX_ROUTES, value => {
    const row = fields(value, sourceFields, ['topic', ...guideFields], invalid);
    if (!kinds.includes(row.kind)) invalid();
    const route = { target: relative(row.target), section: ordinal(row.section), heading: line(row.heading, 1024),
      kind: row.kind, fact: line(row.fact, 2048) };
    if ('topic' in row) {
      if (!names.has(row.topic)) invalid();
      route.topic = row.topic;
    }
    if (row.kind === 'decision') {
      if (!route.topic) invalid();
      route.query = line(row.query, 512);
      route.guideSection = ordinal(row.guideSection);
      route.guideHeading = line(row.guideHeading, 1024);
    } else if (guideFields.some(key => key in row)) invalid();
    return route;
  });
}

/** Plan against the reviewed inventory only. Topic names and protected
 * targets never add destinations or grant access to additional notes. */
export async function maintainTopics(store, input, options = {}) {
  const args = fields(input, TOPIC_SCHEMA.required, Object.keys(TOPIC_SCHEMA.properties), invalid);
  const { cursor, topics: groups, protect: retained, routes: mappings, ...context } = args;
  const review = libraryArguments(context);
  const topics = 'topics' in args ? parseTopics(groups) : [];
  const protect = 'protect' in args ? parseProtected(retained) : [];
  const routes = 'routes' in args ? parseRoutes(mappings, topics) : [];
  const plan = { topics, protect, routes };
  const paging = comparisonPosition(args, ['topics-v1', review, plan]);
  return previewComparison(store, { review, ...paging }, options, scan => buildTopicPlan(scan, review.scope, plan));
}
