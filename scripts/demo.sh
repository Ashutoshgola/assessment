#!/usr/bin/env bash
# Usage: ./scripts/demo.sh <duplicate|flaky|dead|parallel|crash|burst>
API=http://localhost:3001
RUN=$(date +%s)

sql() {
  docker compose exec -T postgres psql -U postgres -d webhooks "$@"
}

send() {
  # send <eventId> <orderId> [simulate]
  local sim=""
  if [ -n "$3" ]; then sim=",\"simulate\":\"$3\""; fi
  curl -s -o /dev/null -X POST $API/webhooks -H "Content-Type: application/json" \
    -d "{\"eventId\":\"$1\",\"type\":\"order.created\",\"data\":{\"orderId\":\"$2\"$sim}}"
}

case "$1" in
  duplicate)
    ID=dup_$RUN
    seq 1 20 | xargs -P 20 -I{} curl -s -o /dev/null -X POST $API/webhooks \
      -H "Content-Type: application/json" \
      -d "{\"eventId\":\"$ID\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-DUP\"}}"
    sleep 4
    echo "events rows (want 1):"
    sql -t -A -c "SELECT count(*) FROM events WHERE event_id='$ID'"
    echo "processed_orders rows (want 1):"
    sql -t -A -c "SELECT count(*) FROM processed_orders WHERE event_id='$ID'"
    ;;

  flaky)
    ID=flaky_$RUN
    send $ID ORD-F fail_then_succeed:2
    sleep 15
    sql -c "SELECT attempt_number, worker_id, result, error FROM event_attempts WHERE event_id='$ID' ORDER BY attempt_number"
    sql -c "SELECT status, attempt_count FROM events WHERE event_id='$ID'"
    sql -c "SELECT count(*) AS processed_rows FROM processed_orders WHERE event_id='$ID'"
    ;;

  dead)
    ID=dead_$RUN
    send $ID ORD-D always_fail
    sleep 30
    sql -c "SELECT status, attempt_count, attempt_limit, last_error FROM events WHERE event_id='$ID'"
    sql -c "SELECT count(*) AS processed_rows FROM processed_orders WHERE event_id='$ID'"
    echo "to retry it manually: curl -X POST $API/events/$ID/retry"
    ;;

  parallel)
    for i in 1 2 3 4; do send par_${RUN}_$i ORD-P$i slow:8; done
    sleep 4
    sql -c "SELECT event_id, locked_by, status FROM events WHERE event_id LIKE 'par_${RUN}_%' ORDER BY event_id"
    echo "two events should be processing on different workers at once"
    ;;

  crash)
    ID=crash_$RUN
    send $ID ORD-X slow:15
    sleep 3
    W=$(sql -t -A -c "SELECT locked_by FROM events WHERE event_id='$ID'" | tr -d '[:space:]')
    if [ -z "$W" ]; then echo "no worker claimed it yet, run again"; exit 1; fi
    echo "killing $W"
    docker kill $(docker compose ps -q $W)
    sleep 40
    sql -c "SELECT attempt_number, worker_id, result, error FROM event_attempts WHERE event_id='$ID' ORDER BY attempt_number"
    sql -c "SELECT status, attempt_count FROM events WHERE event_id='$ID'"
    sql -c "SELECT count(*) AS processed_rows FROM processed_orders WHERE event_id='$ID'"
    docker compose start $W
    ;;

  burst)
    START=$(date +%s)
    seq 1 500 | xargs -P 50 -I{} curl -s -o /dev/null -X POST $API/webhooks \
      -H "Content-Type: application/json" \
      -d "{\"eventId\":\"burst_${RUN}_{}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-B{}\"}}"
    echo "all 500 accepted in $(( $(date +%s) - START ))s"
    while true; do
      LEFT=$(sql -t -A -c "SELECT count(*) FROM events WHERE event_id LIKE 'burst_${RUN}_%' AND status IN ('pending','processing')")
      echo "still unfinished: $LEFT"
      [ "$LEFT" = "0" ] && break
      sleep 2
    done
    sql -c "SELECT status, count(*) FROM events WHERE event_id LIKE 'burst_${RUN}_%' GROUP BY status"
    sql -c "SELECT count(*) AS processed_rows, count(DISTINCT event_id) AS distinct_events FROM processed_orders WHERE event_id LIKE 'burst_${RUN}_%'"
    ;;

  *)
    echo "usage: $0 <duplicate|flaky|dead|parallel|crash|burst>"
    ;;
esac