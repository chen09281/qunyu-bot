import { HelpImage } from '../help-image.mjs';

export const funHelpImageSize = { width: 1080, height: 2760 };

export class FunHelpImage extends HelpImage {
  constructor(options = {}) {
    super({
      ...options,
      ...funHelpImageSize,
      page: new URL('./help.html', import.meta.url),
      label: '娱乐工坊帮助图片'
    });
  }
}
