// Runtime module compiled from backend/build-it alongside the viewer host.
import type {BuildPlan, ModelPart} from '../ui/build-plan.d.ts';
export function loadGuide(modelPath: string, parts: ModelPart[]): Promise<BuildPlan>;
