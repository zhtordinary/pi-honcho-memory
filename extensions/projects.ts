import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertProjectSessionName } from "./session-key-policy.ts";

export interface SemanticProject {
  id: string;
  name: string;
  aliases?: string[];
  relatedProjects?: string[];
}

interface ProjectRegistry {
  projects?: SemanticProject[];
}

export const PROJECTS_PATH = join(homedir(), ".honcho", "projects.json");

export const readProjectRegistry = async (): Promise<SemanticProject[]> => {
  try {
    const parsed = JSON.parse(await readFile(PROJECTS_PATH, "utf8")) as ProjectRegistry;
    return Array.isArray(parsed.projects)
      ? parsed.projects.filter((project) => project?.id && project?.name)
      : [];
  } catch {
    return [];
  }
};

const normalizedTerms = (project: SemanticProject): string[] =>
  [project.id, project.name, ...(project.aliases ?? [])]
    .map((term) => term.trim().toLocaleLowerCase())
    .filter((term) => term.length >= 2);

export const classifyProject = (prompt: string, projects: SemanticProject[]): SemanticProject | null => {
  const text = prompt.toLocaleLowerCase();
  let best: { project: SemanticProject; score: number } | null = null;

  for (const project of projects) {
    let score = 0;
    for (const term of normalizedTerms(project)) {
      if (!text.includes(term)) continue;
      score += term.length + (term === project.id.toLocaleLowerCase() || term === project.name.toLocaleLowerCase() ? 20 : 0);
    }
    if (score > 0 && (!best || score > best.score)) best = { project, score };
  }

  return best?.project ?? null;
};

export const projectSessionKey = (project: SemanticProject, peerName: string, prefix: boolean): string => {
  const safeId = project.id.replace(/[^a-zA-Z0-9_-]/g, "_");
  assertProjectSessionName(safeId);
  return prefix ? `${peerName.replace(/[^a-zA-Z0-9_-]/g, "_")}_${safeId}` : safeId;
};

export const projectSearchQuery = (prompt: string, project: SemanticProject | null): string => {
  if (!project) return prompt;
  const related = project.relatedProjects?.length ? ` related:${project.relatedProjects.join(",")}` : "";
  return `[project:${project.id} name:${project.name}${related}] ${prompt}`;
};
