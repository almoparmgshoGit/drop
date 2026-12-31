import { BadRequestException, Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { join } from 'path';
import { PSM, Worker, createWorker } from 'tesseract.js';
import { TravelDocument, documentFromLines } from '../../common/utils/travel-document.util';

/** The package is a function when required; its types describe the ES module form. */
const sharp: typeof import('sharp').default = require('sharp');

const DATA = join(__dirname, '..', '..', '..', 'assets', 'ocr');
const MAX_WAITING = 3;
const IDLE_MS = 10 * 60 * 1000;
const MAX_PIXELS = 40_000_000;
/** The lines sit at the bottom of the page and are seldom level in a photo: each try is a part of the picture and a turn. */
const TRIES: { from: number; turn: number }[] = [
  { from: 0.5, turn: 0 },
  { from: 0, turn: 0 },
  { from: 0.4, turn: 3 },
  { from: 0.4, turn: -3 },
];

/**
 * Reads the machine-readable lines in a photo of a passport or an ID card, on this server: the photo goes to no outside
 * service, and is dropped once read. One reader takes the photos in turn, so a busy hour never fills the processor.
 */
@Injectable()
export class DocumentReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(DocumentReaderService.name);
  private worker: Promise<Worker> | null = null;
  private turn: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private idle: NodeJS.Timeout | null = null;

  async onModuleDestroy() {
    await this.stop();
  }

  async read(photo: Buffer): Promise<TravelDocument | null> {
    if (this.waiting >= MAX_WAITING) throw new ServiceUnavailableException('قراءة الوثائق مشغولة الآن، أعد المحاولة بعد لحظات');
    this.waiting += 1;
    const result = this.turn.then(() => this.readNow(photo));
    this.turn = result.catch(() => undefined);
    try {
      return await result;
    } finally {
      this.waiting -= 1;
      if (this.idle) clearTimeout(this.idle);
      this.idle = setTimeout(() => void this.stop(), IDLE_MS);
      this.idle.unref();
    }
  }

  private async readNow(photo: Buffer) {
    let page: { data: Buffer; info: { width: number; height: number } };
    try {
      page = await sharp(photo, { limitInputPixels: MAX_PIXELS }).rotate().greyscale().resize({ width: 1800 }).normalise().png().toBuffer({ resolveWithObject: true });
    } catch {
      throw new BadRequestException('تعذّرت قراءة الصورة، التقطها من جديد');
    }
    const { width, height } = page.info;
    try {
      const worker = await this.start();
      for (const { from, turn } of TRIES) {
        const top = Math.floor(height * from);
        const part = await sharp(page.data).extract({ left: 0, top, width, height: height - top }).rotate(turn, { background: '#808080' }).png().toBuffer();
        const found = documentFromLines((await worker.recognize(part)).data.text);
        if (found) return found;
      }
      return null;
    } catch (error) {
      this.logger.error(`Document reading failed: ${(error as Error)?.message ?? error}`);
      await this.stop();
      throw new ServiceUnavailableException('تعذّرت قراءة الوثيقة الآن، أدخل البيانات يدويًا');
    }
  }

  private start() {
    this.worker ??= createWorker('mrz', 1, {
      langPath: DATA,
      gzip: false,
      cacheMethod: 'none',
      errorHandler: (error) => this.logger.warn(`Document reader: ${error}`),
    }).then(async (worker) => {
      await worker.setParameters({ tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<', tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
      return worker;
    });
    return this.worker;
  }

  private async stop() {
    if (this.idle) clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = null;
    await worker?.then((w) => w.terminate()).catch(() => undefined);
  }
}
