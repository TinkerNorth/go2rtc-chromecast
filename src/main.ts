import { version as clientVersion } from '../package.json';
import { createReceiver } from './app/receiver';
import { createCafRuntime } from './cast/cafRuntime';
import './css/receiver.css';
import { createGo2rtcEngine } from './stream/go2rtcEngine';
import { createDomRenderer } from './ui/renderer';

const castRuntime = createCafRuntime();
const renderer = createDomRenderer(document);
const streamEngine = createGo2rtcEngine(renderer.getMediaElements());
const receiver = createReceiver({
    castRuntime,
    clientVersion,
    renderer,
    streamEngine
});

let shuttingDown = false;

/**
 * Stop active camera streams and release all receiver resources once on page unload.
 */
function handleShutdown(): void {
    if (shuttingDown) {
        return;
    }

    shuttingDown = true;
    receiver.shutdown();
}

window.addEventListener('pagehide', handleShutdown, { once: true });
window.addEventListener('beforeunload', handleShutdown, { once: true });

receiver.start();
