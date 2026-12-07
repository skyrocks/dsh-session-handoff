// 派单记录：谁把什么活派给了哪个会话、投递到哪一条事件、现在什么状态。
//
// 只用于「过一会儿回来问『做好了吗』」时对账，不参与投递本身。写在
// $DSH_HOME/session-handoff/jobs.json，一个插件一个文件，不碰 DSH 自己的存储。
// 读写全部吞掉异常：记录丢了顶多回一句「没有记录」，绝不能让派单失败。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MAX_JOBS = 200;

export function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv.trim();
  return join(homedir(), ".dsh");
}

export function jobsPath() {
  return join(dshHome(), "session-handoff", "jobs.json");
}

function readAll(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const jobs = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    return jobs.filter((job) => job !== null && typeof job === "object" && typeof job.id === "string");
  } catch {
    return [];
  }
}

function writeAll(path, jobs, logger) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const body = JSON.stringify({ version: 1, jobs: jobs.slice(0, MAX_JOBS) }, null, 2);
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, body);
    renameSync(temporary, path);
  } catch (error) {
    logger?.warn?.(`session-handoff: 派单记录写入失败：${String(error)}`);
  }
}

/**
 * 一个极小的记录簿：内存为准，每次变更后落盘。
 * @param {string} [path] 记录文件路径；默认 $DSH_HOME/session-handoff/jobs.json
 * @param {object} [logger] 可选日志
 */
export function createJobStore(path = jobsPath(), logger) {
  let jobs = readAll(path);

  const persist = () => writeAll(path, jobs, logger);

  return {
    path,
    /** 最近的在前。 */
    list() {
      return [...jobs].sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0));
    },
    /** 记一笔新派单，返回带 id 的记录。 */
    add(job) {
      const record = {
        id: `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: "sent",
        ...job
      };
      jobs = [record, ...jobs].slice(0, MAX_JOBS);
      persist();
      return record;
    },
    /** 按 id 更新；未知 id 返回 null。 */
    update(id, patch) {
      const index = jobs.findIndex((job) => job.id === id);
      if (index < 0) return null;
      const next = { ...jobs[index], ...patch, updatedAt: Date.now() };
      jobs[index] = next;
      persist();
      return next;
    },
    /** 最近一次派到某个目标会话的记录。 */
    /**
     * 这个目标最近一次"还等着回复"的派单。
     *
     * 只认 status === "sent"：已经 replied 的老记录再被 handoff_wait 拿到，
     * 会把旧基线和新轮次混在一起，永远等不到（或立刻误报完成）。
     */
    latestForTarget(sessionId) {
      let best = null;
      for (const job of jobs) {
        if (job.target !== sessionId) continue;
        if ((job.status ?? "sent") !== "sent") continue;
        if (best === null || (job.createdAt ?? 0) > (best.createdAt ?? 0)) best = job;
      }
      return best;
    }
  };
}
