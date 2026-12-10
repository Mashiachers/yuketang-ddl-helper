const id = { type: 'string', minLength: 1, maxLength: 256 };
const refresh = { type: 'boolean' };
const query = { type: 'string', minLength: 1, maxLength: 128 };
const limit = { type: 'integer', minimum: 1, maximum: 500 };
export const exportModes = ['knowledge-base', 'notebooklm', 'ai-context', 'json-only', 'markdown-only'] as const;

function tool(description: string, properties: Record<string, object> = {}, required?: string[]) {
  return { description, inputSchema: { type: 'object' as const, properties, required, additionalProperties: false as const } };
}

export const toolDefinitions = {
  list_courses: tool('List available courses.', { refresh, query, limit }),
  get_course: tool('Get a course by ID.', { courseId: id, refresh }, ['courseId']),
  list_assignments: tool('List assignments and exams for a course.', { courseId: id, refresh, query, limit }, ['courseId']),
  get_upcoming_deadlines: tool('List pending deadlines in the next 168 hours by default.', {
    withinHours: { type: 'integer', minimum: 1, maximum: 8784 }, refresh,
  }),
  list_course_materials: tool('List course material metadata.', { courseId: id, refresh, query, limit }, ['courseId']),
  download_material: tool('Save one authorized material locally.', {
    courseId: id, resourceKey: { type: 'string', minLength: 1, maxLength: 1024 }, refresh,
  }, ['courseId', 'resourceKey']),
  export_course: tool('Export one course to a local ZIP. Include binaries only when requested.', {
    courseId: id, mode: { type: 'string', enum: exportModes }, includeFiles: { type: 'boolean' }, refresh,
  }, ['courseId']),
  get_sync_status: tool('Read the local resource index summary.'),
  get_changes_since: tool('Compare with an ISO 8601 timestamp. Refreshes by default.', {
    since: { type: 'string', format: 'date-time' }, refresh,
  }, ['since']),
};

export type ToolName = keyof typeof toolDefinitions;
export const toolNames = Object.keys(toolDefinitions) as ToolName[];
