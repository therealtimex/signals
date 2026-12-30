/** What a route that starts or stops a run answers. Empty when the answer is no JSON, so look at `response.ok` too. */
export async function readRunAnswer(response: Response): Promise<{ error?: string; workflowRunId?: string; agent?: string; underWayRunId?: string }> {
  return response.json().catch(() => ({}));
}
