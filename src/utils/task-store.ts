import * as fs from 'fs';
import * as path from 'path';

// ============================================================================
// TASK STORE (P0-2)
// ============================================================================

export interface TaskProgress {
  done: number;
  total: number;
}

export interface TaskRecord {
  taskId: string;
  goal: string;
  itemName: string;              // block/item being collected
  progress: TaskProgress;
  checkpoint: { lastAction: string; lastPosition?: { x: number; y: number; z: number } };
  lastError?: string;
  consecutiveFailures: number;   // same-action failure streak for loop detection
  status: 'planned' | 'running' | 'paused' | 'done';
}

const MAX_CONSECUTIVE_FAILURES = 3;

/** Resolve tasks.json location: project working dir by default. */
function taskFilePath(): string {
  return path.join(process.cwd(), 'tasks.json');
}

export function loadTasks(): Record<string, TaskRecord> {
  try {
    const raw = fs.readFileSync(taskFilePath(), 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    return {};
  }
}

export function saveTasks(tasks: Record<string, TaskRecord>): void {
  fs.writeFileSync(taskFilePath(), JSON.stringify(tasks, null, 2), 'utf8');
}

export function createTask(goal: string, itemName: string, total: number): TaskRecord {
  const tasks = loadTasks();
  const taskId = `task_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const record: TaskRecord = {
    taskId,
    goal,
    itemName,
    progress: { done: 0, total },
    checkpoint: { lastAction: 'planned' },
    consecutiveFailures: 0,
    status: 'planned',
  };
  tasks[taskId] = record;
  saveTasks(tasks);
  return record;
}

export function updateProgress(taskId: string, done: number, action?: string): void {
  const tasks = loadTasks();
  const task = tasks[taskId];
  if (!task) return;
  task.progress.done = done;
  task.checkpoint = {
    lastAction: action || task.checkpoint.lastAction,
  };
  if (task.progress.done >= task.progress.total) {
    task.status = 'done';
  }
  saveTasks(tasks);
}

/** Record a failure of the same action; returns how many in a row so far. */
export function recordFailure(taskId: string, error: string): number {
  const tasks = loadTasks();
  const task = tasks[taskId];
  if (!task) return 0;
  task.consecutiveFailures += 1;
  task.lastError = error;
  task.status = 'paused';
  saveTasks(tasks);
  return task.consecutiveFailures;
}

/** Clear the failure streak after a successful round. */
export function clearFailures(taskId: string): void {
  const tasks = loadTasks();
  const tasks2 = tasks;
  const task = tasks2[taskId];
  if (!task) return;
  task.consecutiveFailures = 0;
  task.lastError = undefined;
  task.status = 'running';
  saveTasks(tasks2);
}

/**
 * Count how many of `itemName` actually sit in the bot inventory right now.
 * itemName is a substring match (e.g. "stone" matches "stone").
 */
export function countInInventory(inventory: { name: string; count: number }[], itemName: string): number {
  return inventory
    .filter(i => i.name === itemName || i.name.includes(itemName.toLowerCase()))
    .reduce((sum, i) => sum + i.count, 0);
}

export interface ResumeReport {
  taskId: string;
  goal: string;
  verified: boolean;
  ledgerDone: number;        // what tasks.json claims
  inventoryCount: number;    // what the bot actually has
  remaining: number;         // total - inventoryCount (when verified)
  nextAction: string;
  loopDetected?: string;
}

/**
 * Resume a task by cross-checking the ledger against the REAL inventory.
 * If the ledger disagrees with the backpack, verified:false and the actual
 * count wins — never report the ledger blindly.
 */
export function resumeTask(
  taskId: string,
  inventory: { name: string; count: number }[]
): ResumeReport | null {
  const tasks = loadTasks();
  const task = tasks[taskId];
  if (!task) return null;

  const actual = countInInventory(inventory, task.itemName);
  const ledgerDone = task.progress.done;
  const verified = ledgerDone === actual;

  // Trust the inventory: the ledger is a hint, the backpack is the truth.
  task.progress.done = actual;
  if (actual >= task.progress.total) {
    task.status = 'done';
  }
  saveTasks(tasks);

  const report: ResumeReport = {
    taskId,
    goal: task.goal,
    verified,
    ledgerDone,
    inventoryCount: actual,
    remaining: Math.max(0, task.progress.total - actual),
    nextAction: actual >= task.progress.total
      ? '任务已完成，无需继续'
      : `继续 collect_block ${task.itemName}（还差 ${Math.max(0, task.progress.total - actual)} 个）`,
  };

  if (task.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    report.loopDetected = `同一动作已连败 ${task.consecutiveFailures} 次，别原地重试——换路径或先看周围`;
  }
  return report;
}

export function listTasks(): TaskRecord[] {
  return Object.values(loadTasks());
}

/** Get the single active (planned/running) task, if any — for auto bookkeeping. */
export function activeTask(): TaskRecord | null {
  const all = listTasks();
  return all.find(t => t.status === 'planned' || t.status === 'running') || null;
}
