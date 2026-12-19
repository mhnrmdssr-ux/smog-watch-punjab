FROM nginx:alpine
RUN rm -f /etc/nginx/conf.d/default.conf
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html /usr/share/nginx/html/index.html
COPY app.js /usr/share/nginx/html/app.js
COPY style.css /usr/share/nginx/html/style.css
COPY chart.umd.min.js /usr/share/nginx/html/chart.umd.min.js
COPY vendor/ /usr/share/nginx/html/vendor/
COPY favicon.png /usr/share/nginx/html/favicon.png
COPY favicon.png /usr/share/nginx/html/favicon.ico