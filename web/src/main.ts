import { mountWebNvim } from './ui';

const root = document.getElementById('app');
if (!root) {
  throw new Error('#app mount element missing');
}

void mountWebNvim(root);
