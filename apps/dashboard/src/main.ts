import 'virtual:uno.css';
import { createApp } from 'vue';
import App from './App.vue';
import { createAppRouter } from './router';
import { createServices, servicesKey } from './services';

const services = createServices();
const router = createAppRouter(services);

createApp(App).provide(servicesKey, services).use(router).mount('#app');
