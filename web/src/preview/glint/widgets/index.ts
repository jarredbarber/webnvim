// Adapted from jarredbarber/glint (src/widgets/index.ts)

import type { WidgetHandler } from './types';
import { taskHandler } from './task';

export const widgets: WidgetHandler[] = [taskHandler];
