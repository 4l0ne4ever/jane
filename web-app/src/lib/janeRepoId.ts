/** A name Hub-style tools accept for one of Jane's models (`jane/<slug>`). */
export function janeRepoId(modelId: string): string {
  const slug =
    (modelId.split('/').pop() ?? modelId)
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/\.{2,}/g, '.')
      .replace(/^[-._]+|[-._]+$/g, '')
      .slice(0, 90) || 'model'
  return `jane/${slug}`
}
