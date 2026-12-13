import './css/setup.css';
import { mountSetupApp } from './ui/setupApp';

const controller = mountSetupApp(document);

window.addEventListener(
    'pagehide',
    () => {
        controller.dispose();
    },
    { once: true }
);
