// 同じリポジトリの全 worktree で検査枠を共有する。ロックは OS が異常終了時にも解放する。
// 検査中にも次の依頼を登録できるよう、排他専用のファイルと受付表を分ける。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { git } from './lib.mjs';

const delay = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function shipDirectory(tree) {
  const dir = path.join(git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'agentpwa-ship');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function withShipLock(dir, task, log, completed = () => false) {
  const lock = new DatabaseSync(path.join(dir, 'lock.db'));
  try {
    let nextLog = 0;
    for (;;) {
      if (completed()) return;
      try {
        lock.exec('BEGIN IMMEDIATE');
        break;
      } catch (e) {
        if (e.errcode !== 5) throw e; // SQLITE_BUSY
      }
      if (Date.now() >= nextLog) {
        log('別の取り込みを待っています。再実行は不要です');
        nextLog = Date.now() + 60000;
      }
      delay(1000);
    }
    if (!completed()) return task();
  } finally {
    lock.close();
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}

// 待機中のどのプロセスでも次の組を取り込める。先頭のプロセスが落ちても続行する。
export function enqueue(dir, tree, head, runBatch, log) {
  const db = new DatabaseSync(path.join(dir, 'queue.db'));
  let id;
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER, tree TEXT, head TEXT, result TEXT
      )`);
    id = db.prepare('INSERT INTO jobs(pid, tree, head) VALUES(?,?,?)').run(process.pid, tree, head).lastInsertRowid;
    const get = db.prepare('SELECT result FROM jobs WHERE id=?');
    const save = db.prepare('UPDATE jobs SET result=? WHERE id=? AND result IS NULL');
    const remove = db.prepare('DELETE FROM jobs WHERE id=?');
    const done = () => get.get(id)?.result;
    const finish = (job, result) => save.run(JSON.stringify({ ...result, source: job.head }), job.id);
    const active = (job) => alive(job.pid) && get.get(job.id)?.result === null;
    log(`受付 #${id}（${head.slice(0, 7)}）`);
    for (;;) {
      withShipLock(dir, () => {
        // 同時に到着した依頼をまとめる。後続が多くても切り分けが長引かないよう最大4件。
        delay(1200);
        const jobs = [];
        for (const job of db.prepare('SELECT id,pid,tree,head,result FROM jobs ORDER BY id').all()) {
          if (!alive(job.pid)) remove.run(job.id);
          else if (!job.result && jobs.length < 4) jobs.push(job);
        }
        if (!jobs.length) throw new Error('受付情報が見つかりません');
        log(`取り込み対象 ${jobs.map((j) => '#' + j.id).join(', ')}`);
        try {
          runBatch(jobs, finish, active);
        } catch (e) {
          for (const job of jobs) finish(job, { result: 'failed', notes: [e.message] });
        }
      }, log, done);
      const result = done();
      if (result) return JSON.parse(result);
    }
  } finally {
    if (id != null) db.prepare('DELETE FROM jobs WHERE id=?').run(id);
    db.close();
  }
}
