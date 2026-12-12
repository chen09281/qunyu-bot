import { readFileSync } from 'node:fs';
import { HelpImage } from '../help-image.mjs';

export const healthHelpImageSize = { width: 1080, height: 2340 };

export class HealthPlannerHelpImage {
  constructor(cardRenderer = null) {
    this.cardRenderer = cardRenderer;
    this.helper = new HelpImage({
      ...healthHelpImageSize,
      page: new URL('./help.html', import.meta.url),
      label: '健康饮食帮助图片'
    });
    this.buffer = null;
  }

  async create() {
    if (this.buffer) return `base64://${this.buffer.toString('base64')}`;
    if (this.cardRenderer) {
      if (!this.cardRenderer.available) return null;
      const html = readFileSync(new URL('./help.html', import.meta.url), 'utf8');
      const png = await this.cardRenderer.renderHtmlToPng({
        html,
        ...healthHelpImageSize,
        scale: 1
      });
      this.buffer = png;
      return `base64://${png.toString('base64')}`;
    }
    return this.helper.create();
  }

  cancel() {
    this.helper.cancel();
  }
}
