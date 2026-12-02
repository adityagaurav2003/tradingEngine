const MAX_QUEUE = 1000;
class CommandQueue {
  constructor(db) {
    this.db = db;
    this.ready = false;
    this.pending = 0;
    this.tail = Promise.resolve();
  }
  queue(work) {
    if (!this.ready || !this.db.owned)
      return Promise.reject(Object.assign(new Error('Trading unavailable'), { status: 503 }));
    if (this.pending >= MAX_QUEUE)
      return Promise.reject(Object.assign(new Error('Queue full'), { status: 503 }));
    this.pending++;
    const result = this.tail.then(work);
    this.tail = result
      .catch(() => {})
      .finally(() => {
        this.pending--;
      });
    return result;
  }

}
module.exports = { CommandQueue };
