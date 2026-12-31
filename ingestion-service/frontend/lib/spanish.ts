/**
 * Spanish of Mexico for every text of the interface, by its English text.
 * Texts with markup are ours, never from a feed.
 */
export const SPANISH: Readonly<Record<string, string>> = {
    'Live figures':
        'Cifras en vivo',
    'Loading':
        'Cargando',
    'About this map':
        'Acerca de este mapa',
    'Show details':
        'Ver detalles',
    'Show less':
        'Ver menos',
    'City':
        'Ciudad',
    'Search':
        'Buscar',
    'Close':
        'Cerrar',
    'What are you looking at?':
        '¿Qué estás viendo?',
    'Reading the map':
        'Cómo leer el mapa',
    'What is missing':
        'Qué falta',
    'Show route lines':
        'Mostrar las rutas',
    '<a href="https://github.com/EderGtz/GTFS-Realtime-Stream-Engine">Source code and documentation on GitHub</a>':
        '<a href="https://github.com/EderGtz/GTFS-Realtime-Stream-Engine">Código y documentación en GitHub</a>',
    'Something wrong with the streets? <a href="https://www.openstreetmap.org/fixthemap">Report it to OpenStreetMap</a>.':
        '¿Hay un error en las calles? <a href="https://www.openstreetmap.org/fixthemap">Repórtalo a OpenStreetMap</a>.',
    'MBTA Live Transit Map':
        'MBTA: mapa en vivo',
    'How late Boston\'s buses and trains are right now, measured against the published timetable from the raw MBTA feed.':
        'Qué tan tarde van ahora los autobuses y trenes de Boston, comparados con el horario oficial de la MBTA.',
    'MBTA Live':
        'MBTA en vivo',
    'How far Boston\'s buses and trains are running from their timetable right now.':
        'Qué tan lejos de su horario van ahora los autobuses y trenes de Boston.',
    'Loading live vehicles':
        'Cargando vehículos',
    'Vehicles by how far off schedule they are. Press one to highlight it on the map.':
        'Vehículos según qué tan lejos van de su horario. Presiona una categoría para resaltarla en el mapa.',
    'Very late':
        'Muy tarde',
    'over 10 min':
        'más de 10 min',
    'Late':
        'Tarde',
    '5 to 10 min':
        'de 5 a 10 min',
    'Slightly late':
        'Algo tarde',
    '3 to 5 min':
        'de 3 a 5 min',
    'Early':
        'Adelantado',
    'over 3 min':
        'más de 3 min',
    'On time':
        'A tiempo',
    'within 3 min':
        'hasta 3 min',
    'Bunched':
        'Pegados',
    'pairs within 100 m':
        'pares a menos de 100 m',
    'Find a route':
        'Busca una ruta',
    'Furthest behind':
        'Los más atrasados',
    'Bunched pairs':
        'Pares pegados',
    'All routes':
        'Todas las rutas',
    'Last 3 minutes':
        'Últimos 3 minutos',
    'Stops on time, by hour':
        'Paradas a tiempo, por hora',
    'History range':
        'Rango del historial',
    '1 day':
        '1 día',
    '3 days':
        '3 días',
    '7 days':
        '7 días',
    '14 days':
        '14 días',
    'Percentage of stops on time over the selected range. The figures below summarize it.':
        'Porcentaje de paradas a tiempo en el rango elegido. Las cifras de abajo lo resumen.',
    'How to read these figures':
        'Cómo leer estas cifras',
    'A stop is on time when the vehicle arrives or leaves within 3 minutes of the timetable, early or late.':
        'Una parada cuenta a tiempo si el vehículo llega o sale con 3 minutos de diferencia o menos, antes o después.',
    'Gaps ignore direction: 2 minutes early and 2 minutes late both count as 2 minutes. One vehicle counts once for every stop it makes.':
        'Las diferencias no distinguen el sentido: 2 minutos antes y 2 minutos después cuentan como 2 minutos. Un vehículo cuenta una vez por cada parada que hace.',
    'In the chart, the line is the average, weighted by the vehicles in service. On ranges over a day, each band runs from the worst hour to the best hour in that block. Blank stretches had no service. Hours use your time zone.':
        'En la gráfica, la línea es el promedio, ponderado por los vehículos en servicio. En rangos de más de un día, cada banda va de la peor a la mejor hora de ese bloque. En los tramos vacíos no hubo servicio. Las horas usan tu zona horaria.',
    'Map of vehicles in Boston':
        'Mapa de vehículos en Boston',
    'Only route <strong id="route-chip-id"></strong>':
        'Solo la ruta <strong id="route-chip-id"></strong>',
    'Show all':
        'Ver todas',
    'Every MBTA bus, subway and commuter rail vehicle that reached or left a stop in the last 3 minutes, compared with its timetable. The map updates every 30 seconds.':
        'Cada autobús, metro y tren de la MBTA que llegó a una parada o salió de ella en los últimos 3 minutos, comparado con su horario. El mapa se actualiza cada 30 segundos.',
    'Small grey dots are on time. Markers grow and darken with the delay, and past 5 minutes they show the minutes late. Zoomed out, only the worst delays that fit keep their number. Blue diamonds are running early. Press a category in the legend to highlight only those vehicles, and press it again to show all.':
        'Los puntos grises pequeños van a tiempo. Los marcadores crecen y se oscurecen con el retraso, y a partir de 5 minutos muestran cuántos llevan. De lejos, solo conservan su número los peores retrasos que caben. Los rombos azules van adelantados. Presiona una categoría para resaltar solo esos vehículos, y otra vez para verlos todos.',
    'A ring marks a <strong>bunched pair</strong>: two vehicles on the same route and direction that stayed within 100 meters of each other. Riders behind them wait longer. If one of the two has not reached a stop in the last 3 minutes, its position is unknown and only one ring, marked with a 2, appears.':
        'Un anillo marca un <strong>par pegado</strong>: dos vehículos de la misma ruta y sentido que se mantuvieron a menos de 100 metros. Quien viene después espera más. Si uno de los dos no ha llegado a una parada en los últimos 3 minutos, no se sabe dónde está y aparece un solo anillo, marcado con un 2.',
    'The lines are the usual path of every route that runs today, in its official color. Hide them with "Show route lines". Opening a route highlights its own.':
        'Las líneas son el recorrido habitual de cada ruta que opera hoy, con su color oficial. Ocúltalas con "Mostrar las rutas". Al abrir una ruta se resalta la suya.',
    'Vehicles between stops for more than 3 minutes, and trips that are not in the published timetable. Differences over 30 minutes are discarded because they are usually matching errors.':
        'Los vehículos que llevan más de 3 minutos entre paradas y los viajes que no están en el horario oficial. Las diferencias de más de 30 minutos se descartan porque suelen ser errores.',
    'How the data gets here':
        'Cómo llegan los datos',
    '<strong>MBTA feed</strong> raw GTFS-Realtime positions':
        '<strong>Datos de la MBTA</strong> posiciones en GTFS-Realtime',
    '<strong>Ingestion</strong> decodes and validates, TypeScript':
        '<strong>Ingesta</strong> decodifica y valida, TypeScript',
    '<strong>Kafka</strong> carries every position':
        '<strong>Kafka</strong> transporta cada posición',
    '<strong>Analytics</strong> matches stops to the timetable, Python':
        '<strong>Análisis</strong> compara las paradas con el horario, Python',
    '<strong>MongoDB and PostgreSQL</strong> live state and hourly history':
        '<strong>MongoDB y PostgreSQL</strong> estado en vivo e historial por hora',
    '<strong>This map</strong> reads a public API':
        '<strong>Este mapa</strong> lee una API pública',
    'Live Bus Map':
        'Mapa de autobuses en vivo',
    'Where the buses are right now, and which ones are running bunched together. Independent project, not an official site.':
        'Dónde van los autobuses ahora y cuáles van pegados. Proyecto independiente, no es un sitio oficial.',
    'Live buses':
        'Autobuses en vivo',
    'Where the buses are right now, and which ones are running together. Not an official site.':
        'Dónde van los autobuses ahora y cuáles van pegados. No es un sitio oficial.',
    'Loading live buses':
        'Cargando autobuses',
    'Buses in service by line. Press one to highlight it on the map.':
        'Autobuses en servicio por línea. Presiona una para resaltarla en el mapa.',
    'How often does a bus pass?':
        '¿Cada cuánto pasa un autobús?',
    'Type a station':
        'Escribe una estación',
    'All stations':
        'Todas las estaciones',
    'Buses that do not report their route are not counted, so the real gaps can be shorter.':
        'No se cuentan los autobuses que no informan su ruta, así que la espera real puede ser menor.',
    'Longest gaps in the last hour':
        'Los huecos más largos de la última hora',
    'Buses running together':
        'Autobuses pegados',
    'Independent project, not an official site.':
        'Proyecto independiente, no es un sitio oficial.',
    'Map of buses':
        'Mapa de autobuses',
    'Every bus that is on a route and reported its position in the last 5 minutes. The map updates every 30 seconds.':
        'Cada autobús que está en una ruta e informó su posición en los últimos 5 minutos. El mapa se actualiza cada 30 segundos.',
    'Each circle is a bus with the number and color of its line. Press a line in the legend to highlight it, and press it again to show all.':
        'Cada círculo es un autobús con el número y el color de su línea. Presiona una línea para resaltarla, y otra vez para verlas todas.',
    'Zoomed out, a circle covers several blocks and the two directions of a line are drawn on top of each other, so buses look closer than they are. Zoom in to see the real distance.':
        'De lejos, un círculo tapa varias cuadras y los dos sentidos de la línea quedan encimados, así que los autobuses parecen más juntos de lo que están. Acércate para ver la distancia real.',
    'A double ring marks two buses of the same line that are moving together, within 100 meters of each other. Riders behind them wait longer. Buses parked or waiting at a terminal are not counted.':
        'Un anillo doble marca dos autobuses de la misma línea que avanzan juntos, a menos de 100 metros. Quien viene después espera más. No se cuentan los estacionados ni los que esperan en una terminal.',
    'How often a bus passes':
        'Cada cuánto pasa un autobús',
    'Zoom in and press a station, or search for it. The feed does not say when a bus reaches a station, so that moment is worked out from two consecutive positions along its route, usually 30 seconds apart. The figures cover the last hour at most.':
        'Acércate y presiona una estación, o búscala. Los datos no dicen cuándo llega un autobús a una estación, así que ese momento se calcula con dos posiciones seguidas sobre su ruta, normalmente con 30 segundos de diferencia. Las cifras cubren como máximo la última hora.',
    'The average wait is longer than half the gap when buses come bunched, because more people arrive during the long gaps.':
        'La espera promedio es mayor que la mitad del intervalo cuando los autobuses vienen pegados, porque más gente llega durante los huecos largos.',
    'Delays: the feed does not say which trip each bus is making, so it cannot be compared with the timetable. Buses without a route, which are usually parked, are left out.':
        'Los retrasos: los datos no dicen qué viaje hace cada autobús, así que no se puede comparar con el horario. Los autobuses sin ruta, casi siempre estacionados, no aparecen.',
    'About the data':
        'Sobre los datos',
    'This is a personal, non-profit project, not an official site.':
        'Este es un proyecto personal sin fines de lucro, no un sitio oficial.',
    'The figures are not official. Only the latest positions are kept, and the average wait of each hour at each station, to know what is usual.':
        'Las cifras no son oficiales. Solo se guardan las posiciones más recientes, y la espera promedio de cada hora en cada estación, para saber qué es lo normal.',
    'just now':
        '0s',
    'Offline, retrying':
        'Sin conexión, reintentando',
    'Offline, data {age} old':
        'Sin conexión, datos de hace {age}',
    'Waiting for vehicle positions':
        'Esperando posiciones',
    'Feed stopped {age} ago':
        'Datos detenidos hace {age}',
    'Delayed, {age} old':
        'Con retraso, hace {age}',
    'Live, {age} old':
        'En vivo, hace {age}',
    'No vehicle at a stop in the last 3 minutes. That is normal overnight.':
        'Ningún vehículo en una parada en los últimos 3 minutos. Es normal de madrugada.',
    'No recent positions. The feed or the pipeline may be down.':
        'No hay posiciones recientes. Puede que los datos o el sistema estén caídos.',
    'of {total} vehicle is more than 5&nbsp;minutes late':
        'de {total} vehículo va más de 5&nbsp;minutos tarde',
    'of {total} vehicles is more than 5&nbsp;minutes late':
        'de {total} vehículos va más de 5&nbsp;minutos tarde',
    'of {total} vehicle are more than 5&nbsp;minutes late':
        'de {total} vehículo van más de 5&nbsp;minutos tarde',
    'of {total} vehicles are more than 5&nbsp;minutes late':
        'de {total} vehículos van más de 5&nbsp;minutos tarde',
    'Unknown route':
        'Ruta desconocida',
    'Unknown':
        'Se desconoce',
    'unknown':
        'desconocida',
    'closest {distance} m':
        'hasta {distance} m',
    'No vehicle is more than 5 minutes late.':
        'Ningún vehículo va más de 5 minutos tarde.',
    'Unknown while positions are missing.':
        'No se sabe mientras falten posiciones.',
    'Live data did not load. Trying again every 30 seconds.':
        'Los datos no cargaron. Se reintenta cada 30 segundos.',
    'Nothing to list until the data loads.':
        'No hay nada que mostrar hasta que carguen los datos.',
    'on time':
        'a tiempo',
    '{minutes} min early':
        '{minutes} min antes',
    '{minutes} min late':
        '{minutes} min tarde',
    'See route {route}':
        'Ver la ruta {route}',
    'Bunched with':
        'Pegado con',
    '{vehicle}, closest {distance} m':
        '{vehicle}, hasta {distance} m',
    '{vehicle} is not on the map: it has not reached a stop in the last 3 minutes.':
        '{vehicle} no está en el mapa: no ha llegado a una parada en los últimos 3 minutos.',
    'Route':
        'Ruta',
    'Vehicle':
        'Vehículo',
    'Last departure':
        'Última salida',
    'Last arrival':
        'Última llegada',
    '{time} ahead of schedule':
        '{time} antes de su horario',
    '{time} behind schedule':
        '{time} después de su horario',
    'Trip':
        'Viaje',
    'Bunched pair':
        'Par pegado',
    'Two vehicles running together on route {route}':
        'Dos vehículos pegados en la ruta {route}',
    'Vehicles':
        'Vehículos',
    'Closest':
        'Lo más cerca',
    '{distance} m apart':
        'a {distance} m',
    'Together for':
        'Juntos durante',
    'Could not reach the server. Check your connection and try again.':
        'No se pudo conectar con el servidor. Revisa tu conexión e intenta de nuevo.',
    'Route IDs use only letters, numbers and hyphens, like 28 or Green-D.':
        'Las rutas solo llevan letras, números y guiones, como 28 o Green-D.',
    'No route has that ID. Try 1, 28, Red or Green-D. Vehicle numbers do not work here.':
        'No hay una ruta con ese nombre. Prueba 1, 28, Red o Green-D. Aquí no sirven los números de vehículo.',
    'Too many requests. Wait a minute and try again.':
        'Demasiadas consultas. Espera un minuto e intenta de nuevo.',
    'The server failed to answer (HTTP {status}). Try again in a moment.':
        'El servidor no respondió (HTTP {status}). Intenta en un momento.',
    'No vehicle on this route reached a stop in the last 3 minutes.':
        'Ningún vehículo de esta ruta llegó a una parada en los últimos 3 minutos.',
    'Stops on time':
        'Paradas a tiempo',
    '{percent}% of {count}':
        '{percent}% de {count}',
    'Average gap':
        'Diferencia promedio',
    '95% are within':
        'El 95% está dentro de',
    'Largest gap':
        'Mayor diferencia',
    '{count}, closest {distance} m':
        '{count}, hasta {distance} m',
    'This route had no service in this range.':
        'Esta ruta no tuvo servicio en este rango.',
    'Worst hour':
        'Peor hora',
    '{percent}% on {time}':
        '{percent}%, {time}',
    'Bunching events':
        'Veces que iban pegados',
    'Bunched at stops':
        'Llegaron pegados',
    'After a long gap':
        'Llegaron tras un hueco largo',
    'Route {route}':
        'Ruta {route}',
    'Loading history':
        'Cargando historial',
    'History did not load (HTTP {status}). Pick a range to try again.':
        'El historial no cargó (HTTP {status}). Elige un rango para reintentar.',
    'History did not load. Pick a range to try again.':
        'El historial no cargó. Elige un rango para reintentar.',
    'No history for this range yet. The pipeline adds one point per hour.':
        'Aún no hay historial para este rango. Se agrega un punto por hora.',
    'Searching':
        'Buscando',
    'Line {line}':
        'Línea {line}',
    'No buses in service right now. That is normal overnight.':
        'No hay autobuses en servicio ahora. Es normal de madrugada.',
    'No recent positions. The feed may be down.':
        'No hay posiciones recientes. Puede que los datos estén caídos.',
    'bus in service':
        'autobús en servicio',
    'buses in service, none running together':
        'autobuses en servicio, ninguno pegado a otro',
    'buses in service, {count} running together with another':
        'autobuses en servicio, {count} van pegados a otro',
    'None right now.':
        'Ninguno en este momento.',
    'Data: {source}. Independent project, not affiliated with or endorsed by {name}.':
        'Datos: {source}. Proyecto independiente, sin relación con {name} ni respaldo suyo.',
    'Data: {source}':
        'Datos: {source}',
    'Bus':
        'Autobús',
    'Speed':
        'Velocidad',
    'Position':
        'Posición',
    '{age} old':
        'hace {age}',
    'Running with':
        'Va pegado a',
    '{vehicle}, {distance} m apart':
        '{vehicle}, a {distance} m',
    '{name} Live Map':
        '{name}: mapa en vivo',
    '{name} Live':
        '{name} en vivo',
    'Mexico City':
        'Ciudad de México',
    'under 1 min':
        'menos de 1 min',
    'not seen yet':
        'aún no se ha visto',
    '{time} ago':
        'hace {time}',
    'To {destination}':
        'Hacia {destination}',
    'No service at this hour.':
        'Sin servicio a esta hora.',
    'Not enough buses to say':
        'Muy pocos autobuses para saberlo',
    'Most scheduled buses were not seen':
        'No se vio a la mayoría de los autobuses programados',
    'They may be on a detour or not running, so the wait cannot be measured.':
        'Quizá van por un desvío o no están circulando, así que no se puede medir la espera.',
    'A bus every {time}':
        'Un autobús cada {time}',
    'Timetable':
        'Horario oficial',
    'no service at this hour':
        'sin servicio a esta hora',
    'every {time}':
        'cada {time}',
    'Average wait':
        'Espera promedio',
    'Longest gap':
        'Hueco más largo',
    'Last bus left':
        'El último salió',
    'Buses counted':
        'Autobuses contados',
    'Not measured yet.':
        'Aún no se ha medido.',
    'The measuring has just started. The figures settle after one hour.':
        'La medición acaba de empezar. Las cifras se estabilizan después de una hora.',
    'Measured over the last hour.':
        'Medido en la última hora.',
    'Measured over the last {time}. The figures settle after one hour.':
        'Medido en los últimos {time}. Las cifras se estabilizan después de una hora.',
    'Not enough buses seen yet.':
        'Aún se han visto muy pocos autobuses.',
    'Nothing far from the timetable.':
        'Nada lejos del horario oficial.',
    '{station}, to {destination}':
        '{station}, hacia {destination}',
    'Type the name of a station.':
        'Escribe el nombre de una estación.',
    'No station has that name.':
        'No hay una estación con ese nombre.',
    'On-time %':
        '% a tiempo',
    'all hours in service':
        'todas las horas con servicio',
    '{hours} of {total} hours in service':
        '{hours} de {total} horas con servicio',
    'On-time':
        'A tiempo',
    'Avg dev':
        'Dif. promedio',
    'Bunching':
        'Pegados',
    '{title} — {hours}h bucket ({service})':
        '{title}, bloque de {hours} h ({service})',
    'On-time: {average}% (range {lowest}-{highest}%)':
        'A tiempo: {average}% (de {lowest} a {highest}%)',
    'worst hour':
        'peor hora',
    'per hour':
        'por hora',
    'P95':
        'P95',
    'Zones':
        'Zonas',
    'What the zones show':
        'Qué muestran las zonas',
    'Wait':
        'Espera',
    'Nearest':
        'Más cercana',
    'Missing':
        'Faltantes',
    'Each zone is the part of the city that has that station closest. Distances are in a straight line, and the walk adds 30% for the streets. The areas without a station leave out the Metro and every other service, so they are clues and not a plan.':
        'Cada zona es la parte de la ciudad que tiene más cerca esa estación. Las distancias son en línea recta, y la caminata suma un 30% por las calles. Los huecos sin estación no toman en cuenta el Metro ni otros servicios, así que son pistas y no un plan.',
    'Where do riders wait the most?':
        '¿Dónde se espera más?',
    'Which station is closest?':
        '¿Cuál estación queda más cerca?',
    'Where are stations missing?':
        '¿Dónde faltan estaciones?',
    'Circle with no station inside':
        'Círculo sin ninguna estación adentro',
    'Up to {to} min':
        'Hasta {to} min',
    'Over {from} min':
        'Más de {from} min',
    '{from} to {to} min':
        '{from} a {to} min',
    'Not measured':
        'Sin medir',
    'The wait cannot be measured: too few buses were seen, maybe because of a detour.':
        'No se puede medir la espera: se vieron muy pocos autobuses, quizá por un desvío.',
    'Average wait: {wait}. By the timetable: {planned}.':
        'Espera promedio: {wait}. Según el horario: {planned}.',
    'From {best} to {worst}, depending on the line and direction.':
        'De {best} a {worst}, según la línea y el sentido.',
    'From {best} to {worst}, depending on the direction.':
        'De {best} a {worst}, según el sentido.',
    '{distance} away, about {walk} min on foot.':
        'A {distance}, unos {walk} min caminando.',
    'Too far for most people to walk.':
        'Está lejos para llegar a pie.',
    'See {station}':
        'Ver {station}',
    'Near {station}':
        'Cerca de {station}',
    'Move the pointer over the map. A click keeps the point, and another one releases it.':
        'Mueve el cursor por el mapa. Con un clic fijas el punto, y con otro lo sueltas.',
    'Tap the map to choose a point.':
        'Toca el mapa para elegir un punto.',
    'Longest average waits':
        'Donde más se espera',
    'Largest areas without a station':
        'Los huecos más grandes sin estación',
    'Worse than usual':
        'Peor de lo normal',
    'Average distance from the timetable in the last hour, against the same hour on other days.':
        'Diferencia promedio con el horario en la última hora, comparada con la misma hora de otros días.',
    '{now} min, usual {usual}':
        '{now} min, normal {usual}',
    'Last hour':
        'Última hora',
    'As usual, or better':
        'Como siempre, o mejor',
    'Off the timetable by {now} on average. On a weekday at this hour, {usual} is usual.':
        'Se aparta del horario {now} en promedio. Entre semana, a esta hora, lo normal es {usual}.',
    'Off the timetable by {now} on average. On a weekend at this hour, {usual} is usual.':
        'Se aparta del horario {now} en promedio. En fin de semana, a esta hora, lo normal es {usual}.',
    'Usual wait at this hour':
        'Espera normal a esta hora',
    '{time}, now it is worse':
        '{time}, ahora está peor',
    'Worse than usual: at this hour it is {usual}.':
        'Peor de lo normal: a esta hora suele ser de {usual}.',
    'Usual at this hour: {usual}.':
        'Lo normal a esta hora: {usual}.',
};