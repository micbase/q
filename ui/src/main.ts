import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import App from './App.vue'
import NewTicket from './views/NewTicket.vue'
import TicketDetail from './views/TicketDetail.vue'
import Projects from './views/Projects.vue'
import Containers from './views/Containers.vue'
import Auth from './views/Auth.vue'
import './style.css'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', component: NewTicket },
    { path: '/new', component: NewTicket },
    { path: '/projects', component: Projects },
    { path: '/containers', component: Containers },
    { path: '/auth', component: Auth },
    { path: '/tickets/:id', component: TicketDetail, props: true },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})

createApp(App).use(router).mount('#app')
