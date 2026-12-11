import { Injectable } from '@nestjs/common';

@Injectable()
export class RoomLockService {

  private readonly locks = new Map<number, Promise<void>>();

  async runExclusive<T>(
    roomId: number,
    operation: () => Promise<T>,
  ): Promise<T> {

    const previous = this.locks.get(roomId) ?? Promise.resolve();

    let release!: () => void;

    const current = new Promise<void>((resolve) => {
      release = resolve;
    });

    this.locks.set(roomId, current);

    await previous;

    try {
      return await operation();
    } finally {
      release();

      if (this.locks.get(roomId) === current) {
        this.locks.delete(roomId);
      }
    }
  }

  async runExclusiveMany<T>(
    roomIds: number[],
    operation: () => Promise<T>,
  ): Promise<T> {

    const ids = [...new Set(roomIds)].sort((a, b) => a - b);

    const acquire = async (index: number): Promise<T> => {
      if (index >= ids.length) {
        return await operation();
      }

      return await this.runExclusive(ids[index], async () => {
        return await acquire(index + 1);
      });
    };

    return await acquire(0);
  }
}